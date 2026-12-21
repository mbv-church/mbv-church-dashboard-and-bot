import { mapHintHtml } from './mapHint';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { GroupItem, MapBootstrap, MapSnapshotBody, MapSnapshotOk } from '@contracts';
import { apiGet, apiPost } from '../../shared/api/client';
import { MapSnapshotView } from './MapSnapshotView';
import { useGroups, useMe } from '../../shared/api/queries';
import { ru } from '../../shared/i18n/ru';
import { applyFilters, deleteView, EMPTY_TABLE_STATE, loadViews, type SavedView, type TableState } from '../../shared/filters';
import { useAppNav } from '../../shared/nav';
import { Button, Popover } from '../../shared/ui';
import { groupsConfig, personalGroups } from './config';
import { FilterPanel, filterChipLabel } from './FilterPanel';
import { mapSession, mapTiming, readMapView, writeMapView, type MapView } from './mapSession';
import { loadYandexMaps, type YMap, type YMaps, type YPlacemark } from '../../shared/yandexMaps';
import styles from './Reference.module.css';

const t = ru.reference.map;
const MAP_KEY = ['map', 'config'] as const;
/** Центр и масштаб, пока вид не выбирали: Санкт-Петербург с пригородами. */
const CENTER: [number, number] = [59.93, 30.31];
const ZOOM = 9;

type Kind = 'active' | 'potential';
/** Закрытой и аннулированной группе на карте не место: туда не направляют. «Потенциальная» — свой переключатель, остальное — «Действующие». */
const OFF_MAP: ReadonlySet<string> = new Set(['Закрыта', 'Аннулирована']);
const kindOf = (g: GroupItem): Kind | null => (OFF_MAP.has(g.status) ? null : g.status === 'Потенциальная' ? 'potential' : 'active');
/** Онлайн-группа помечена районом «Онлайн» (как в подборе, `plan/engine.ts`): своего поля «формат» у группы нет. */
export const ONLINE_DISTRICT = 'Онлайн';
const isOnline = (g: GroupItem): boolean => g.district === ONLINE_DISTRICT;
/** Цвет метки: «не направлять» — серая, потенциальная — оранжевая, остальные — синие. Те же цвета на снимке (`mapSnapshot.ts`). */
const presetOf = (g: GroupItem): string =>
  g.doNotRefer ? 'islands#grayCircleDotIcon' : kindOf(g) === 'potential' ? 'islands#orangeCircleDotIcon' : 'islands#blueCircleDotIcon';

const shotTime = (iso: string): string =>
  new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Снимок создаётся при первом открытии; карта, метки и фильтры работают без загрузки JS API.
 * «Обновить» фиксирует свежие координаты и открывает живую карту. Камерных групп нет никогда.
 */
export function GroupsMap({ autoShow = false }: { autoShow?: boolean }) {
  const nav = useAppNav();
  const me = useMe();
  const queryClient = useQueryClient();
  const config = useQuery({ queryKey: MAP_KEY, queryFn: ({ signal }) => apiGet<MapBootstrap>('map/config', signal), staleTime: 60_000 });
  const groupsQuery = useGroups();
  const [data, setData] = useState<readonly GroupItem[] | null>(mapSession.frozen);
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'error'>(mapSession.live ? 'loading' : 'idle');
  const [snapshotError, setSnapshotError] = useState(false);
  const autoAttempted = useRef(false);
  const [view, setViewState] = useState<MapView>(readMapView);
  const setView = useCallback((patch: Partial<MapView>) => {
    setViewState((v) => {
      const next = { ...v, ...patch };
      writeMapView(next);
      return next;
    });
  }, []);
  // Отбор карты — свой, не таблицы «Справочника»: по умолчанию на карте все группы, а не только «Принимает новых».
  // Сохранённые виды общие с таблицей групп (их только применяют здесь), поэтому настроенный там вид годится и для карты.
  const filter: TableState = useMemo(() => ({ ...EMPTY_TABLE_STATE, filters: view.filters }), [view.filters]);
  const [views, setViews] = useState<SavedView[]>(() => loadViews(groupsConfig.id));
  const myName = me.data?.person?.name ?? null;
  const filterConfig = useMemo(
    () => personalGroups(myName ?? '', me.data?.person?.coordinatorId),
    [myName, me.data?.person?.coordinatorId],
  );
  const [ymaps, setYmaps] = useState<YMaps | null>(null);
  const [map, setMap] = useState<YMap | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const placemarks = useRef<YPlacemark[]>([]);
  const openRef = useRef(nav.openGroup);
  openRef.current = nav.openGroup;
  // Вид не выбирали — живая карта один раз охватит все метки; выбранный вид не сбиваем.
  const autoFit = useRef(view.center === null);

  const freeze = useCallback((items: readonly GroupItem[]) => {
    mapSession.frozen = items;
    setData(items);
  }, []);

  // Первые данные фиксируются, дальше — только по «Обновить».
  useEffect(() => {
    if (data === null && groupsQuery.data) freeze(groupsQuery.data.items);
  }, [data, groupsQuery.data, freeze]);

  const base = useMemo(() => (data ?? []).filter((g) => kindOf(g) !== null && !g.chamber), [data]);
  // Строки те же, что в таблице групп: значит, и поля, и значения в окне «Фильтры» совпадают со справочником.
  const rows = useMemo(() => base.map(filterConfig.toRow), [base, filterConfig]);
  const visible = useMemo(() => {
    const keep = new Set(applyFilters(rows, view.filters, filterConfig.fields).map((r) => r._key));
    return base.filter((g) => keep.has(String(g.id)) && view.kinds[kindOf(g)!] && !(view.noOnline && isOnline(g)) && (view.noRefer || !g.doNotRefer));
  }, [base, rows, filterConfig, view.filters, view.kinds, view.noOnline, view.noRefer]);
  const withCoords = useMemo(() => visible.filter((g) => g.coords !== null), [visible]);

  const startLive = useCallback(async (count: boolean, refetch: boolean) => {
    setState('loading');
    try {
      // Открытие считается до загрузки скрипта (его запрос и расходует лимит); если скрипт на странице уже есть, лимит не тратим.
      const present = mapSession.live || window.ymaps !== undefined;
      const boot = count && !present ? await apiPost<MapBootstrap>('map/loaded', {}) : queryClient.getQueryData<MapBootstrap>(MAP_KEY);
      if (boot) queryClient.setQueryData(MAP_KEY, boot);
      if (refetch) {
        const fresh = await groupsQuery.refetch();
        if (fresh.data) {
          freeze(fresh.data.items);
          if (boot?.staticReady) {
            const center = view.center ?? CENTER;
            const ids = fresh.data.items.filter((g) => kindOf(g) !== null && !g.chamber && g.coords !== null).map((g) => g.id);
            try {
              const saved = await apiPost<MapSnapshotOk>('map/snapshot', { center: { lat: center[0], lon: center[1] }, zoom: view.zoom ?? ZOOM, groupIds: ids, baseOnly: true });
              setSnapshotError(false);
              queryClient.setQueryData<MapBootstrap>(MAP_KEY, (b) => b ? { ...b, snapshot: saved.snapshot } : b);
            } catch {
              setSnapshotError(true);
            }
          }
        }
      }
      if (!boot?.apiKey) { setState('idle'); return; }
      setYmaps(await loadYandexMaps(boot.apiKey));
      mapSession.live = true;
      setState('ready');
    } catch {
      setState('error');
    }
  }, [queryClient, groupsQuery, freeze, view.center, view.zoom]);

  // Скрипт уже загружен на этой странице — карта живая сразу, без кнопки.
  const apiKey = config.data?.apiKey ?? null;
  useEffect(() => {
    if (mapSession.live && apiKey && !ymaps) void startLive(false, false);
  }, [apiKey, ymaps, startLive]);

  useEffect(() => {
    const boot = config.data;
    if (!autoShow || !boot?.apiKey || mapSession.live || ymaps || autoAttempted.current || state !== 'idle') return;
    if (boot.staticReady && !snapshotError) return;
    autoAttempted.current = true;
    void startLive(true, false);
  }, [autoShow, config.data, ymaps, state, snapshotError, startLive]);

  // Карта создаётся, когда скрипт загружен и контейнер уже на странице; при уходе со страницы уничтожается.
  useEffect(() => {
    if (!ymaps || !container.current) return;
    const saved = readMapView();
    const created = new ymaps.Map(container.current, { center: saved.center ?? CENTER, zoom: saved.zoom ?? ZOOM, controls: ['zoomControl', 'fullscreenControl'] });
    created.events.add('boundschange', () => setView({ center: created.getCenter(), zoom: created.getZoom() }));
    setMap(created);
    return () => {
      placemarks.current = [];
      created.destroy();
      setMap(null);
    };
  }, [ymaps, setView]);

  // Метки пересобираются при смене данных или переключателей: карта и скрипт остаются прежними.
  useEffect(() => {
    if (!map || !ymaps) return;
    for (const p of placemarks.current) map.geoObjects.remove(p);
    placemarks.current = withCoords.map((g) => {
      const p = new ymaps.Placemark([g.coords!.lat, g.coords!.lon], { hintContent: mapHintHtml(g) }, { preset: presetOf(g) });
      p.events.add('click', () => openRef.current(g.id));
      map.geoObjects.add(p);
      return p;
    });
    if (autoFit.current && withCoords.length > 0) {
      autoFit.current = false;
      const lats = withCoords.map((g) => g.coords!.lat);
      const lons = withCoords.map((g) => g.coords!.lon);
      map.setBounds([[Math.min(...lats), Math.min(...lons)], [Math.max(...lats), Math.max(...lons)]], { checkZoomRange: true, zoomMargin: 40 });
      setView({ center: map.getCenter(), zoom: map.getZoom() });
    }
  }, [map, ymaps, withCoords, setView]);

  // Фон без меток можно масштабировать и фильтровать локально. Список координат сервер сохраняет отдельно.
  const boot = config.data;
  const snapshotCenter = view.center ?? CENTER;
  const snapshotZoom = view.zoom ?? ZOOM;
  const signature = data !== null ? JSON.stringify([snapshotCenter, snapshotZoom]) : null;
  useEffect(() => {
    if (!boot?.staticReady || signature === null) return;
    // Статический фон делаем без меток: фильтры и масштаб работают в браузере без запросов к Яндексу.
    if (mapSession.live || boot.snapshot?.baseOnly === true) return;
    if (mapSession.pushed === signature) return;
    const body: MapSnapshotBody = { center: { lat: snapshotCenter[0], lon: snapshotCenter[1] }, zoom: snapshotZoom, groupIds: base.filter((g) => g.coords !== null).map((g) => g.id), baseOnly: true };
    const timer = window.setTimeout(() => {
      mapSession.pushed = signature;
      apiPost<MapSnapshotOk>('map/snapshot', body)
        .then((r) => { setSnapshotError(false); queryClient.setQueryData<MapBootstrap>(MAP_KEY, (b) => (b ? { ...b, snapshot: r.snapshot } : b)); })
        .catch(() => { mapSession.pushed = null; setSnapshotError(true); });
    }, mapTiming.snapshotDelayMs);
    return () => window.clearTimeout(timer);
  }, [boot?.staticReady, boot?.snapshot?.baseOnly, signature, snapshotCenter, snapshotZoom, queryClient, base]);

  const noKey = boot !== undefined && boot.apiKey === null;
  const spent = boot !== undefined && boot.loadsToday >= boot.dailyLimit;
  const noCoords = visible.filter((g) => g.coords === null).length;
  const live = ymaps !== null;
  const snapshot = !live && state !== 'loading' && boot?.snapshot?.baseOnly === true ? boot.snapshot : null;
  const savedMarkers = new Map(snapshot?.markers?.map((m) => [m.id, m]) ?? []);
  const snapshotGroups = visible.flatMap((g) => {
    const saved = savedMarkers.get(g.id);
    return saved ? [{ ...g, coords: { lat: saved.lat, lon: saved.lon } }] : [];
  });
  const buttonText = state === 'loading'
    ? t.loading
    : live || mapSession.live
      ? t.refresh
      : boot
        ? (boot.snapshot ? t.refreshLeft : t.showLeft)(boot.loadsToday, boot.dailyLimit)
        : t.show;

  return (
    <section className={styles.mapBox} aria-labelledby="groups-map-title">
      <div className={styles.mapHead}>
        <h3 id="groups-map-title" className={styles.mapTitle}>
          {t.title}
        </h3>
        <div role="group" aria-label={t.filtersLabel} className={styles.mapKinds}>
          <label>
            <input type="checkbox" checked={view.kinds.active} onChange={(e) => setView({ kinds: { ...view.kinds, active: e.target.checked } })} /> {t.active}
          </label>
          <label>
            <input type="checkbox" checked={view.kinds.potential} onChange={(e) => setView({ kinds: { ...view.kinds, potential: e.target.checked } })} /> {t.potential}
          </label>
          <label>
            <input type="checkbox" checked={view.noOnline} onChange={(e) => setView({ noOnline: e.target.checked })} /> {t.noOnline}
          </label>
          <label>
            <input type="checkbox" checked={view.noRefer} onChange={(e) => setView({ noRefer: e.target.checked })} /> {t.noRefer}
          </label>
        </div>
        <Popover label={ru.reference.filters} badge={view.filters.length || undefined} title={ru.reference.filters}>
          <FilterPanel
            config={filterConfig}
            rows={rows}
            state={filter}
            views={views}
            onChange={(next) => setView({ filters: next.filters })}
            onDeleteView={(name) => setViews(deleteView(groupsConfig.id, name))}
          />
        </Popover>
        <Button size="sm" variant="primary" onClick={() => void startLive(true, true)} disabled={state === 'loading' || noKey || boot === undefined}>
          {buttonText}
        </Button>
      </div>
      {view.filters.length > 0 && (
        <ul className={styles.fchips} aria-label={ru.reference.currentFilter}>
          {view.filters.map((fl, i) => (
            <li key={`${fl.field}-${fl.op}-${fl.value}-${i}`} className={styles.fchip}>
              {filterChipLabel(fl)}
              <button
                type="button"
                aria-label={`${ru.reference.removeFilter}: ${filterChipLabel(fl)}`}
                onClick={() => setView({ filters: view.filters.filter((_, j) => j !== i) })}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {noKey && (
        <p className={styles.mapNote} role="note">
          {t.noKey}{' '}
          {me.data?.role === 'super' && (
            <button type="button" className={styles.mapLink} onClick={() => nav.goSettingsSection('map')}>
              {t.noKeyFix}
            </button>
          )}
        </p>
      )}
      {spent && !live && <p className={styles.mapNote} role="note">{t.limitReached}</p>}
      {state === 'error' && (
        <p className={styles.mapError} role="alert">
          {t.loadError}
        </p>
      )}
      {!live && boot && !boot.staticReady && <p className={styles.mapNote}>Для снимка нужен ключ Static API в настройках карты.</p>}
      {!live && boot?.staticReady && !snapshot && !snapshotError && <p className={styles.mapNote}>Загружаем снимок карты…</p>}
      {snapshotError && <p className={styles.mapError} role="alert">Не удалось сохранить снимок карты. Проверьте ключ Static API в настройках.</p>}
      {live && <div ref={container} className={styles.mapCanvas} role="region" aria-label={t.mapLabel} />}
      {snapshot && (
        <>
          <MapSnapshotView takenAt={snapshot.takenAt} center={snapshot.center ?? { lat: snapshotCenter[0], lon: snapshotCenter[1] }} zoom={snapshot.zoom ?? snapshotZoom} groups={snapshotGroups} open={nav.openGroup} />
          <p className={styles.mapNote}>{t.snapshotAt(shotTime(snapshot.takenAt), snapshot.skipped)}</p>
        </>
      )}
      <p className={styles.mapNote}>{t.count(live ? withCoords.length : snapshotGroups.length, noCoords)}</p>
      <p className={styles.mapNote}>{t.hint}</p>
    </section>
  );
}
