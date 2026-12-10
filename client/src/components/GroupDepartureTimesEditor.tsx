import { useState } from 'react';
import { Check, ChevronsUpDown, Clock, LockKeyhole, Save, Users } from 'lucide-react';
import { useLanguage } from '@/contexts/LanguageContext';
import { transliterateName } from '@/utils/transliterate';
import { attendanceTimeInput } from '@shared/attendance-time';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Command, CommandGroup, CommandItem, CommandList } from '@/components/ui/command';

type DepartureRecord = { groupId: number; eventAt: string; actorName: string | null };
export type GroupDepartureDraft = {
  groupIds: number[];
  time: string;
  exceptions: Array<{ groupId: number; time: string }>;
};
type Props = {
  workDate: string;
  groups: Array<{ id: number; name: string }>;
  records: DepartureRecord[];
  canSave: boolean;
  disabled: boolean;
  isPending: boolean;
  onSave: (draft: GroupDepartureDraft) => void;
};
const validTime = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const interpolate = (text: string, values: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));

export function GroupDepartureTimesEditor({ workDate, groups, records, canSave, disabled, isPending, onSave }: Props) {
  const { t, language, isRTL } = useLanguage();
  const copy = t.groupCallTimesPage;
  const direction = isRTL ? 'rtl' : 'ltr';
  const displayName = (name: string) => language === 'en' ? transliterateName(name) : name;
  const timeLabel = (value: string) => {
    if (!validTime(value)) return copy.notRecorded;
    const [hour, minute] = value.split(':').map(Number);
    return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? copy.am : copy.pm}`;
  };
  const [commonTime, setCommonTime] = useState('');
  const [exceptions, setExceptions] = useState<Record<number, string>>({});
  const [selectedGroupId, setSelectedGroupId] = useState('all');
  const [pickerOpen, setPickerOpen] = useState(false);
  const byGroup = new Map(records.map(record => [record.groupId, record]));
  const unsavedGroups = groups.filter(group => !byGroup.has(group.id));
  const unsavedIds = new Set(unsavedGroups.map(group => group.id));
  const selectedGroup = groups.find(group => String(group.id) === selectedGroupId);
  const selectedRecord = selectedGroup && byGroup.get(selectedGroup.id);
  const resolvedTime = (groupId: number) => {
    const record = byGroup.get(groupId);
    return record ? attendanceTimeInput(record.eventAt) : (exceptions[groupId] ?? commonTime);
  };
  const savedCount = groups.length - unsavedGroups.length;
  const exceptionCount = unsavedGroups.filter(group => exceptions[group.id] !== undefined && exceptions[group.id] !== commonTime).length;
  const hasInvalidException = unsavedGroups.some(group => exceptions[group.id] !== undefined && !validTime(exceptions[group.id]));
  const editingDisabled = disabled || !canSave;
  const handleSave = () => {
    if (editingDisabled || !unsavedGroups.length || !validTime(commonTime) || hasInvalidException) return;
    if (!window.confirm(interpolate(copy.confirmDepartures, { count: unsavedGroups.length, date: workDate }))) return;
    onSave({
      groupIds: unsavedGroups.map(group => group.id),
      time: commonTime,
      exceptions: Object.entries(exceptions)
        .filter(([id, time]) => unsavedIds.has(Number(id)) && time !== commonTime)
        .map(([groupId, time]) => ({ groupId: Number(groupId), time })),
    });
  };

  return <Card>
    <CardHeader className="border-b"><CardTitle className="flex items-center gap-2 text-base"><Clock className="h-5 w-5 text-primary" />{copy.departureTitle}<Badge variant="outline" className="ms-auto">{workDate}</Badge></CardTitle></CardHeader>
    <CardContent className="space-y-6 pt-6">
      <div className="grid gap-5 sm:grid-cols-2">
        <div className="space-y-2"><Label htmlFor="common-departure-time">{copy.commonDepartureTime}</Label>
          <Input id="common-departure-time" type="time" lang={language} className="h-12 text-lg" value={commonTime} disabled={editingDisabled} onChange={event => setCommonTime(event.target.value)} />
          <p className="text-xs text-muted-foreground">{copy.commonTimeHint}</p>
        </div>
        <div className="space-y-2"><Label id="departure-group-label">{copy.departureGroups}</Label>
          <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
            <PopoverTrigger asChild><Button variant="outline" role="combobox" aria-labelledby="departure-group-label" aria-expanded={pickerOpen} disabled={disabled} className="h-12 w-full justify-between font-normal"><span className="flex items-center gap-2"><Users className="h-4 w-4 text-muted-foreground" />{selectedGroup ? displayName(selectedGroup.name) : copy.allGroups}{!selectedGroup && <Badge variant="secondary">{groups.length}</Badge>}</span><ChevronsUpDown className="h-4 w-4 text-muted-foreground" /></Button></PopoverTrigger>
            <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-0" align="start" dir={direction}>
              <Command shouldFilter={false}><CommandList><CommandGroup heading={copy.chooseDepartureExceptionGroup}>
                <CommandItem value="all" onSelect={() => { setSelectedGroupId('all'); setPickerOpen(false); }} className="justify-between"><span className="flex items-center gap-2"><Check className={`h-4 w-4 ${selectedGroupId === 'all' ? 'opacity-100' : 'opacity-0'}`} />{copy.allGroups}</span><span className="text-xs text-muted-foreground">{unsavedGroups.length === 0 ? copy.timesSaved : timeLabel(commonTime)}</span></CommandItem>
                {groups.map(group => <CommandItem key={group.id} value={String(group.id)} onSelect={() => { setSelectedGroupId(String(group.id)); setPickerOpen(false); }} className="justify-between gap-3 py-3">
                  <span className="flex min-w-0 items-center gap-2"><Check className={`h-4 w-4 shrink-0 ${selectedGroupId === String(group.id) ? 'opacity-100' : 'opacity-0'}`} /><span className="truncate">{displayName(group.name)}</span></span>
                  <span className="flex shrink-0 items-center gap-2 text-xs">{byGroup.has(group.id) ? <LockKeyhole aria-label={copy.finalSaved} className="h-3.5 w-3.5 text-muted-foreground" /> : exceptions[group.id] !== undefined && exceptions[group.id] !== commonTime ? <span className="text-amber-600">{copy.exception}</span> : null}<span className="rounded bg-muted px-2 py-1">{timeLabel(resolvedTime(group.id))}</span></span>
                </CommandItem>)}
              </CommandGroup></CommandList></Command>
            </PopoverContent>
          </Popover><p className="text-xs text-muted-foreground">{copy.departureExceptionHint}</p>
        </div>
      </div>
      {selectedGroup && <section className="rounded-xl border border-primary/15 bg-primary/[0.03] p-4" aria-labelledby="departure-exception-heading">
        <h2 id="departure-exception-heading" className="mb-3 text-sm font-semibold">{interpolate(copy.specialTime, { group: displayName(selectedGroup.name) })}</h2>
        <div className="flex flex-wrap items-end gap-4"><div className="w-full space-y-2 sm:w-60"><Label htmlFor="group-departure-time">{copy.groupDepartureTime}</Label><Input id="group-departure-time" type="time" lang={language} value={resolvedTime(selectedGroup.id)} disabled={!!selectedRecord || editingDisabled} onChange={event => setExceptions(previous => ({ ...previous, [selectedGroup.id]: event.target.value }))} /></div>
          {!selectedRecord && <Button variant="ghost" disabled={editingDisabled || exceptions[selectedGroup.id] === undefined} onClick={() => setExceptions(previous => { const next = { ...previous }; delete next[selectedGroup.id]; return next; })}>{copy.useCommonTime}</Button>}
        </div>
        {selectedRecord ? <p className="mt-3 flex items-center gap-1 text-xs text-muted-foreground"><LockKeyhole className="h-3.5 w-3.5" />{copy.finalSaved} — {copy.recordedBy}: {displayName(selectedRecord.actorName || '-')}</p> : <p className="mt-3 text-xs text-muted-foreground">{copy.onlyGroupDepartureChanges}</p>}
      </section>}
      <div className="flex flex-wrap items-center justify-between gap-4 border-t pt-4">
        <p className="text-xs leading-6 text-muted-foreground">{savedCount > 0 && `${interpolate(copy.savedGroupsCount, { count: savedCount })} · `}{interpolate(copy.unsavedGroupsCount, { count: unsavedGroups.length })}{exceptionCount > 0 && ` · ${interpolate(copy.exceptionCount, { count: exceptionCount })}`}</p>
        <Button onClick={handleSave} disabled={editingDisabled || !validTime(commonTime) || hasInvalidException || !unsavedGroups.length}><Save className="h-4 w-4" />{isPending ? copy.saving : copy.saveDepartures}</Button>
      </div>
      {!canSave && <p className="text-xs text-muted-foreground">{unsavedGroups.length === 0 ? copy.allDeparturesFinal : copy.departuresReadOnly}</p>}
    </CardContent>
  </Card>;
}
