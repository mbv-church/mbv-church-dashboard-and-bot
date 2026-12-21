import { mapHint } from './mapHint';
import { useEffect, useState } from 'react';
import type { GroupItem } from '@contracts';
import { mapSnapshotUrl } from '../../shared/api/base';
import styles from './MapSnapshotView.module.css';

const SIZE = { width: 650, height: 450 };
const ECCENTRICITY = 0.0818191908426;

/** Глобальные пиксели эллиптической проекции Меркатора, применяемой картой Яндекса. */
function pixels(lat: number, lon: number, zoom: number): [number, number] {
  const phi = Math.max(-85, Math.min(85, lat)) * Math.PI / 180;
  const sin = Math.sin(phi);
  const mercator = Math.log(Math.tan(Math.PI / 4 + phi / 2) * Math.pow((1 - ECCENTRICITY * sin) / (1 + ECCENTRICITY * sin), ECCENTRICITY / 2));
  const world = 256 * 2 ** zoom;
  return [(lon + 180) / 360 * world, (1 - mercator / Math.PI) / 2 * world];
}

export function snapshotPoint(lat: number, lon: number, center: { lat: number; lon: number }, zoom: number): { x: number; y: number } {
  const [x, y] = pixels(lat, lon, zoom);
  const [cx, cy] = pixels(center.lat, center.lon, zoom);
  return { x: (SIZE.width / 2 + x - cx) / SIZE.width * 100, y: (SIZE.height / 2 + y - cy) / SIZE.height * 100 };
}

export function MapSnapshotView({ takenAt, center, zoom, groups, open }: { takenAt: string; center: { lat: number; lon: number }; zoom: number; groups: readonly GroupItem[]; open: (id: number) => void }) {
  const [scale, setScale] = useState(1);
  const [imageError, setImageError] = useState(false);
  useEffect(() => setImageError(false), [takenAt]);
  return <div className={styles.box}>
    {imageError && <p role="alert">Не удалось открыть сохранённый снимок карты. Нажмите «Обновить».</p>}
    <div className={styles.controls} role="group" aria-label="Масштаб снимка">
      <button type="button" disabled={scale <= 1} onClick={() => setScale((s) => Math.max(1, s - 0.5))} aria-label="Уменьшить карту">−</button>
      <span>{Math.round(scale * 100)}%</span>
      <button type="button" disabled={scale >= 4} onClick={() => setScale((s) => Math.min(4, s + 0.5))} aria-label="Увеличить карту">+</button>
    </div>
    <div className={styles.viewport} tabIndex={0} aria-label="Снимок карты групп">
      <div className={styles.image} style={{ width: `${scale * 100}%` }}>
        <img src={mapSnapshotUrl(takenAt)} alt="Снимок карты домашних групп" width={SIZE.width} height={SIZE.height} onError={() => setImageError(true)} />
        {!imageError && groups.map((g) => {
          if (!g.coords) return null;
          const point = snapshotPoint(g.coords.lat, g.coords.lon, center, zoom);
          if (point.x < 0 || point.x > 100 || point.y < 0 || point.y > 100) return null;
          const color = g.doNotRefer ? 'gray' : g.status === 'Потенциальная' ? 'orange' : 'blue';
          const title = mapHint(g);
          return <button key={g.id} type="button" className={`${styles.marker} ${styles[color]}`} style={{ left: `${point.x}%`, top: `${point.y}%` }} title={title} aria-label={title} onClick={() => open(g.id)} />;
        })}
      </div>
    </div>
    {scale > 1 && <p className={styles.hint}>Для перемещения используйте полосы прокрутки. Увеличивается сохранённый снимок: новые детали не загружаются.</p>}
  </div>;
}
