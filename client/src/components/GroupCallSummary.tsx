import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/contexts/LanguageContext';
import { trpc } from '@/lib/trpc';
import type { GroupCallRoleCenter } from '@shared/groupCallCenterScope';

type Row = { id: number; name: string; count: number; callTime: string | null };
const brands = {
  tolan: { ink: '#392a49', accent: '#267968', shade: '#f1eef5', rule: '#39877b' },
  malqa: { ink: '#a2242b', accent: '#507716', shade: '#f5f5f4', rule: '#95c749' },
};

const tolanOrder = ['ألعاب', 'بنات', 'سودانيين', 'نظافة', 'أخرى'];

function tolanCategory(row: Row) {
  const name = row.name.replace(/[أإآ]/g, 'ا').replace(/[ـ\u064b-\u065f]/g, '');
  // Count "فاست نظافة بنات" only under cleaning.
  return /نظاف[ةه]/.test(name) ? 'نظافة'
    : name.includes('العاب') ? 'ألعاب'
    : name.includes('بنات') ? 'بنات'
    : name.includes('سوداني') ? 'سودانيين' : 'أخرى';
}

function presentRows(rows: Row[]) {
  return rows.filter(row => row.count > 0);
}

function orderTolanRows(rows: Row[]) {
  return presentRows(rows).sort((a, b) => tolanOrder.indexOf(tolanCategory(a)) - tolanOrder.indexOf(tolanCategory(b)));
}

function groupCallCategories(brand: GroupCallRoleCenter, rows: Row[]) {
  if (brand !== 'tolan') return [];
  const counts = new Map<string, number>();
  for (const row of rows) {
    const category = tolanCategory(row);
    counts.set(category, (counts.get(category) ?? 0) + row.count);
  }
  return Array.from(counts, ([name, count]) => ({ name, count }));
}

function clock(value: string | null) {
  if (!value) return '—';
  const [h, m] = value.split(':');
  return `${Number(h) % 12 || 12}:${m} ${Number(h) < 12 ? 'AM' : 'PM'}`;
}

// Draw once at print resolution. The preview and downloaded file use the same PNG.
export async function summaryImage(brand: GroupCallRoleCenter, date: string, rows: Row[]) {
  const logo = new Image();
  logo.src = `/call-${brand}.jpg`;
  await Promise.all([logo.decode(), document.fonts.ready]);
  const palette = brands[brand];
  const canvas = document.createElement('canvas');
  const rowHeight = 48;
  const tableEnd = 220 + rows.length * rowHeight;
  const stripTop = tableEnd + 20;
  const categories = groupCallCategories(brand, rows);
  const bottom = categories.length ? stripTop + 58 : tableEnd;
  const height = bottom + 118;
  const scale = Math.min(2, 8192 / height);
  canvas.width = Math.ceil(1200 * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.scale(scale, scale);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  function rect(x: number, y: number, w: number, h: number, color: string) {
    ctx!.fillStyle = color;
    ctx!.fillRect(x, y, w, h);
  }
  function label(text: string, x: number, y: number, width: number, size: number,
    color = '#171920', bold = false) {
    ctx!.font = `${bold ? 700 : 400} ${size}px Arial, sans-serif`;
    ctx!.direction = /[\u0600-\u06ff]/.test(text) ? 'rtl' : 'ltr';
    ctx!.fillStyle = color;
    ctx!.fillText(text, x, y, width);
  }

  rect(0, 0, 1200, height, '#fff');
  rect(32, 24, 1136, 3, palette.ink);
  const logoWidth = 264;
  const logoHeight = logoWidth * logo.height / logo.width;
  ctx.drawImage(logo, 600 - logoWidth / 2, 86 - logoHeight / 2, logoWidth, logoHeight);
  label(date.split('-').reverse().join('/'), 1042, 86, 225, 32, palette.ink, true);
  rect(32, 145, 1136, 4, palette.rule);
  rect(32, 165, 1136, 55, palette.ink);
  label('المجموعة', 906, 192, 490, 26, '#fff', true);
  label('عدد الحاضرين', 490, 192, 290, 26, '#fff', true);
  label('وقت الاستدعاء', 184, 192, 280, 26, '#fff', true);
  const grid = '#c9ced6';
  let total = 0;
  rows.forEach((row, index) => {
    const y = 220 + index * rowHeight;
    if (index % 2) rect(32, y, 1136, rowHeight, palette.shade);
    label(row.name, 906, y + 24, 492, 24);
    label(String(row.count), 490, y + 24, 275, 27, palette.accent, true);
    label(clock(row.callTime), 184, y + 24, 270, 23);
    rect(32, y + rowHeight - 1, 1136, 1, grid);
    total += row.count;
  });
  for (const x of [32, 336, 644, 1167]) rect(x, 165, 1, tableEnd - 165, grid);

  categories.forEach(({ name, count }, index) => {
    const cellWidth = 1136 / categories.length;
    const right = 1168 - index * cellWidth;
    const left = Math.round(right - cellWidth);
    const width = Math.round(right) - left;
    rect(left, stripTop, width, 58, palette.ink);
    rect(left + 1, stripTop + 1, width - (index ? 1 : 2), 56, palette.shade);
    const number = '(' + count + ')';
    ctx.font = '700 25px Arial, sans-serif';
    const numberWidth = ctx.measureText(number).width;
    const nameWidth = Math.min(ctx.measureText(name).width, cellWidth - numberWidth - 34);
    const center = right - cellWidth / 2;
    label(name, center + (numberWidth + 10) / 2, stripTop + 29, nameWidth, 25, palette.ink, true);
    label(number, center - (nameWidth + 10) / 2, stripTop + 29, numberWidth, 25, palette.accent, true);
  });
  label('إجمالي العمال', 676, bottom + 51, 180, 24, palette.ink, true);
  label(String(total), 490, bottom + 51, 145, 31, palette.accent, true);
  for (const offset of [18, 23, 82]) rect(414, bottom + offset, 152, 2, '#212121');
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG unavailable')), 'image/png'));
}

export function GroupCallSummary({ workDate, costCenterId, brand }: {
  workDate: string; costCenterId: number; brand: GroupCallRoleCenter;
}) {
  const { t } = useLanguage();
  const copy = t.groupCallTimesPage;
  const query = trpc.restaurants.groupCallSummary.useQuery({ workDate, costCenterId },
    { retry: false, refetchOnMount: 'always', refetchInterval: 30000, gcTime: 0,
      select: brand === 'tolan' ? orderTolanRows : presentRows });
  // A different supervisor may have viewed this center and date on the same device.
  const rows = query.isFetchedAfterMount ? query.data : undefined;
  const [preview, setPreview] = useState<{ rows: Row[]; url: string }>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!rows?.length) return;
    let active = true;
    let url: string | undefined;
    setFailed(false);
    summaryImage(brand, workDate, rows).then(blob => {
      if (!active) return;
      url = URL.createObjectURL(blob);
      setPreview({ rows, url });
    }).catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [brand, workDate, rows, attempt]);
  if (query.isError || failed) return <div className="space-y-3 text-center">
    <p role="alert">{copy.summaryError}</p>
    <Button variant="outline" onClick={() => query.isError ? void query.refetch() : setAttempt(n => n + 1)}>{copy.retry}</Button>
  </div>;
  if (rows && !rows.length) return <p className="text-center">{copy.emptySummary}</p>;
  if (!preview || preview.rows !== rows) return <p role="status">{copy.loadingGroups}</p>;
  return <div className="space-y-3">
    <div className="flex justify-end">
      <Button asChild><a download={`${brand}-${workDate}.png`} href={preview.url}><Download />{copy.downloadSummary}</a></Button>
    </div>
    <div className="overflow-x-auto rounded-xl border bg-white shadow-sm">
      <img className="w-full min-w-[620px]" src={preview.url} alt={`${copy.summary} · ${copy[brand]} · ${workDate}`} />
    </div>
    <table className="sr-only" dir="rtl" lang="ar">
      <thead><tr><th>المجموعة</th><th>عدد الحاضرين</th><th>وقت الاستدعاء</th></tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}><td>{row.name}</td><td>{row.count}</td><td>{clock(row.callTime)}</td></tr>)}</tbody>
      <tfoot>
        {groupCallCategories(brand, rows).map(({ name, count }) =>
          <tr key={name}><th>{name}</th><td>{count}</td><td /></tr>)}
        <tr><th>إجمالي العمال</th><td>{rows.reduce((sum, row) => sum + row.count, 0)}</td><td /></tr>
      </tfoot>
    </table>
  </div>;
}
