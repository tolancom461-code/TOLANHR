import { useEffect, useMemo, useState } from 'react';
import { Archive, Check, ChevronsUpDown, Clock, LockKeyhole, Pencil, RefreshCw, Save, Users } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/_core/hooks/useAuth';
import { useLanguage } from '@/contexts/LanguageContext';
import { transliterateName } from '@/utils/transliterate';
import { trpc } from '@/lib/trpc';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { CallDatePicker } from '@/components/CallDatePicker';
import { CallTimePicker } from '@/components/CallTimePicker';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Command, CommandGroup, CommandItem, CommandList } from '@/components/ui/command';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { attendanceTimeInput } from '@shared/attendance-time';
import { getGroupCallRoleCenter, isGroupCallCenterAllowed } from '@shared/groupCallCenterScope';
import { GroupDepartureTimesEditor } from '@/components/GroupDepartureTimesEditor';
import { GroupCallSummary } from '@/components/GroupCallSummary';

type CallGroup = { id: number; name: string; callTime: string | null; eventAt: string | null; actorName: string | null };
type SavedCallEdit = { workDate: string; costCenterId: number; groupId: number; groupName: string; expectedEventAt: string; time: string };
const tolanClosingTypes = ['rides_closed', 'main_gate_closed'] as const;
type TolanClosingType = typeof tolanClosingTypes[number];
const scopedRoles = new Set(['supervisor_tolan', 'supervisor_malqa', 'restaurant_operations']);
const validTime = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
function validDate(value: string) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00Z`) : null;
  return !!date && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function interpolate(text: string, values: Record<string, string | number>) {
  return text.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));
}
function daysBefore(value: string, days: number) {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

export default function GroupCallTimes() {
  const { user } = useAuth();
  const { t, language, isRTL } = useLanguage();
  const copy = t.groupCallTimesPage;
  const direction = isRTL ? 'rtl' : 'ltr';
  const displayName = (name: string) => language === 'en' ? transliterateName(name) : name;
  const timeLabel = (value: string | null | undefined) => {
    if (!value || !validTime(value)) return copy.notRecorded;
    const [hour, minute] = value.split(':').map(Number);
    return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? copy.am : copy.pm}`;
  };
  const errorMessage = (message: string | undefined, fallback: string) => {
    if (!message) return fallback;
    if (language === 'ar') return message;
    const knownErrors: Record<string, string> = copy.errors;
    return knownErrors[message] || (/[\u0600-\u06ff]/.test(message) ? fallback : message);
  };
  const utils = trpc.useUtils();
  const userRole = String(user?.role || '');
  const isScoped = scopedRoles.has(userRole);
  const roleCenter = getGroupCallRoleCenter(userRole);
  const roleCenterLabel = roleCenter === 'tolan' ? copy.tolan : copy.malqa;
  const canViewArchive = userRole === 'admin_affairs' || userRole === 'super_admin';
  const [tab, setTab] = useState('manage');
  const canViewSummary = canViewArchive || !!roleCenter;
  const activeTab = tab === 'summary' && canViewSummary ? tab : canViewArchive ? tab : 'manage';
  const [workDate, setWorkDate] = useState('');
  const [costCenterId, setCostCenterId] = useState('');
  const [commonTime, setCommonTime] = useState('');
  const [closingTime, setClosingTime] = useState('');
  const [tolanClosingTimes, setTolanClosingTimes] = useState<Record<TolanClosingType, string>>({ rides_closed: '', main_gate_closed: '' });
  const [selectedGroupId, setSelectedGroupId] = useState('all');
  const [groupPickerOpen, setGroupPickerOpen] = useState(false);
  const [exceptions, setExceptions] = useState<Record<number, string>>({});
  const [editingCall, setEditingCall] = useState<SavedCallEdit | null>(null);
  const [archiveStart, setArchiveStart] = useState('');
  const [archiveEnd, setArchiveEnd] = useState('');
  const operationalDay = trpc.restaurants.currentWorkDate.useQuery();
  const centers = trpc.costCenters.list.useQuery();
  const userCenters = trpc.users.getUserCostCenters.useQuery(
    { userId: user?.id || 0 }, { enabled: isScoped && !!user?.id },
  );
  const visibleCenters = useMemo(() => {
    const roleCenters = (centers.data || []).filter(center => isGroupCallCenterAllowed(userRole, center));
    if (!isScoped) return roleCenters;
    const assignedIds = new Set((userCenters.data || []).map(row => Number(row.costCenterId)));
    return roleCenters.filter(center => assignedIds.has(Number(center.id)));
  }, [isScoped, userRole, centers.data, userCenters.data]);
  const scopeReady = !!user && !!centers.data && (!isScoped || !!userCenters.data);
  const selectedCenterId = scopeReady && visibleCenters.some(center => String(center.id) === costCenterId) ? Number(costCenterId) : 0;
  const selectedCenter = visibleCenters.find(center => Number(center.id) === selectedCenterId);
  const closingType = !selectedCenter ? null
    : isGroupCallCenterAllowed('supervisor_tolan', selectedCenter) ? 'games_closed'
    : isGroupCallCenterAllowed('supervisor_malqa', selectedCenter) ? 'restaurants_closed' : null;
  const closingLabel = closingType === 'games_closed' ? copy.parkClosing : copy.shopsClosing;
  const canRecordClosingTime = userRole === 'super_admin'
    || (closingType === 'games_closed' && userRole === 'supervisor_tolan')
    || (closingType === 'restaurants_closed' && userRole === 'supervisor_malqa');
  const today = operationalDay.data?.workDate || '';
  const startLimit = operationalDay.data?.controlStartDate || '';
  const dateAllowed = validDate(workDate) && !!today && workDate <= today && (!startLimit || workDate >= startLimit);
  const contextReady = dateAllowed && selectedCenterId > 0;
  const archiveDatesAllowed = validDate(archiveStart) && validDate(archiveEnd) && !!today &&
    archiveStart <= archiveEnd && archiveEnd <= today && (!startLimit || archiveStart >= startLimit);

  useEffect(() => {
    if (!today) return;
    setWorkDate(previous => previous || today);
    setArchiveStart(previous => previous || (startLimit && daysBefore(today, 6) < startLimit ? startLimit : daysBefore(today, 6)));
    setArchiveEnd(previous => previous || today);
  }, [today, startLimit]);
  useEffect(() => {
    if (!scopeReady) return;
    if (roleCenter && visibleCenters.length > 0) {
      const canonicalCode = roleCenter === 'tolan' ? 'CC01' : 'CC06';
      const center = visibleCenters.find(center => String(center.code || '').trim().toUpperCase() === canonicalCode) || visibleCenters[0];
      setCostCenterId(String(center.id));
      return;
    }
    if (visibleCenters.some(center => String(center.id) === costCenterId)) return;
    setCostCenterId(visibleCenters.length === 1 ? String(visibleCenters[0].id) : '');
  }, [scopeReady, visibleCenters, costCenterId, roleCenter]);
  useEffect(() => {
    setCommonTime('');
    setClosingTime('');
    setTolanClosingTimes({ rides_closed: '', main_gate_closed: '' });
    setExceptions({});
    setSelectedGroupId('all');
    setGroupPickerOpen(false);
    setEditingCall(null);
  }, [workDate, costCenterId]);

  const management = trpc.restaurants.groupCallTimeManagement.useQuery(
    { workDate, costCenterId: selectedCenterId },
    { enabled: contextReady, retry: false },
  );
  const history = trpc.restaurants.groupCallHistory.useQuery(
    { startDate: archiveStart, endDate: archiveEnd, costCenterId: selectedCenterId },
    { enabled: canViewArchive && activeTab === 'archive' && selectedCenterId > 0 && archiveDatesAllowed, retry: false },
  );
  const groups: CallGroup[] = management.data?.groups || [];
  const closingRecord = management.data?.closingRecords?.find(record => record.eventType === closingType);
  const unsavedGroups = groups.filter(group => !group.eventAt);
  const unsavedIds = new Set(unsavedGroups.map(group => group.id));
  const selectedGroup = groups.find(group => String(group.id) === selectedGroupId);
  const canSave = !!management.data?.canSave;
  const canEditSavedTimes = userRole === 'super_admin' && !!management.data?.canEditSavedTimes;
  const savedCallTimeLabel = canEditSavedTimes ? copy.callTimeSaved : copy.finalSaved;
  const hasInvalidException = unsavedGroups.some(group => exceptions[group.id] !== undefined && !validTime(exceptions[group.id]));
  const resolvedTime = (group: CallGroup) => group.callTime || (exceptions[group.id] ?? commonTime);
  const exceptionCount = unsavedGroups.filter(group => exceptions[group.id] !== undefined && exceptions[group.id] !== commonTime).length;
  const savedCount = groups.length - unsavedGroups.length;

  const save = trpc.restaurants.recordGroupCalls.useMutation({
    onSuccess: async (result, input) => {
      toast.success(interpolate(copy.callsSaved, { count: result.savedCount }));
      setExceptions({});
      await Promise.all([
        utils.restaurants.groupCallTimeManagement.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.groupCallHistory.invalidate(),
        utils.restaurants.operationalRecords.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecordsReport.invalidate(),
      ]);
    },
    onError: async error => {
      toast.error(errorMessage(error.message, copy.saveCallsError));
      // Preserve the remaining draft if another session has already saved a group.
      await Promise.all([
        utils.restaurants.groupCallTimeManagement.invalidate(),
        utils.restaurants.groupCallHistory.invalidate(),
      ]);
    },
  });
  const updateCall = trpc.restaurants.updateGroupCallTime.useMutation({
    onSuccess: async (_result, input) => {
      toast.success(copy.callTimeUpdated);
      setEditingCall(null);
      await Promise.all([
        utils.restaurants.groupCallTimeManagement.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.groupCallHistory.invalidate(),
        utils.restaurants.operationalRecords.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecordsReport.invalidate(),
      ]);
    },
    onError: async (error, input) => {
      toast.error(errorMessage(error.message, copy.updateCallTimeError));
      if (error.data?.code === 'CONFLICT') setEditingCall(null);
      await Promise.all([
        utils.restaurants.groupCallTimeManagement.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.groupCallHistory.invalidate(),
      ]);
    },
  });
  const saveClosing = trpc.restaurants.recordClosingTime.useMutation({
    onSuccess: async (_result, input) => {
      toast.success(input.type === 'games_closed' ? copy.parkClosingSaved : copy.shopsClosingSaved);
      setClosingTime('');
      await Promise.all([
        utils.restaurants.groupCallTimeManagement.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecords.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecordsReport.invalidate(),
      ]);
    },
    onError: async (error, input) => {
      toast.error(errorMessage(error.message, copy.saveClosingError));
      await utils.restaurants.groupCallTimeManagement.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId });
    },
  });
  const saveDepartures = trpc.restaurants.recordGroupDepartures.useMutation({
    onSuccess: async (result, input) => {
      toast.success(interpolate(copy.departuresSaved, { count: result.savedCount }));
      await Promise.all([
        utils.restaurants.groupCallTimeManagement.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecords.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecordsReport.invalidate(),
      ]);
    },
    onError: async (error, input) => {
      toast.error(errorMessage(error.message, copy.saveDeparturesError));
      await Promise.all([
        utils.restaurants.groupCallTimeManagement.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecords.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecordsReport.invalidate(),
      ]);
    },
  });
  const saveTolanClosing = trpc.restaurants.recordTolanClosingTime.useMutation({
    onSuccess: async (_result, input) => {
      toast.success(input.type === 'rides_closed' ? copy.ridesClosingSaved : copy.mainGateClosingSaved);
      setTolanClosingTimes(previous => ({ ...previous, [input.type]: '' }));
      await Promise.all([
        utils.restaurants.groupCallTimeManagement.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecords.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecordsReport.invalidate(),
      ]);
    },
    onError: async (error, input) => {
      toast.error(errorMessage(error.message, copy.saveClosingError));
      await Promise.all([
        utils.restaurants.groupCallTimeManagement.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecords.invalidate({ workDate: input.workDate, costCenterId: input.costCenterId }),
        utils.restaurants.operationalRecordsReport.invalidate(),
      ]);
    },
  });
  const contextSaving = save.isPending || updateCall.isPending || saveClosing.isPending || saveDepartures.isPending || saveTolanClosing.isPending;
  const editingDisabled = contextSaving || management.isFetching || !canSave;
  const closingEditingDisabled = contextSaving || management.isFetching || !contextReady
    || !management.data || management.isError || !canRecordClosingTime || !!closingRecord;
  const handleSaveClosing = () => {
    if (closingEditingDisabled || !closingType || !validTime(closingTime)) return;
    if (!window.confirm(interpolate(copy.confirmClosing, { closing: closingLabel, date: workDate }))) return;
    saveClosing.mutate({ workDate, costCenterId: selectedCenterId, type: closingType, time: closingTime });
  };
  const tolanClosingLabel = (type: TolanClosingType) => type === 'rides_closed' ? copy.ridesClosing : copy.mainGateClosing;
  const handleSaveTolanClosing = (type: TolanClosingType) => {
    if (contextSaving || management.isFetching || !contextReady || !management.data || management.isError
      || closingType !== 'games_closed' || !canRecordClosingTime
      || management.data.tolanClosingRecords?.some(record => record.eventType === type) || !validTime(tolanClosingTimes[type])) return;
    if (!window.confirm(interpolate(copy.confirmClosing, { closing: tolanClosingLabel(type), date: workDate }))) return;
    saveTolanClosing.mutate({ workDate, costCenterId: selectedCenterId, type, time: tolanClosingTimes[type] });
  };
  const handleSave = () => {
    if (!contextReady || editingDisabled || !validTime(commonTime) || hasInvalidException || !unsavedGroups.length) return;
    if (!window.confirm(interpolate(canEditSavedTimes ? copy.confirmCallsAdmin : copy.confirmCalls, { count: unsavedGroups.length, date: workDate }))) return;
    save.mutate({
      workDate, costCenterId: selectedCenterId, groupIds: unsavedGroups.map(group => group.id), time: commonTime,
      exceptions: Object.entries(exceptions)
        .filter(([id, time]) => unsavedIds.has(Number(id)) && time !== commonTime)
        .map(([groupId, time]) => ({ groupId: Number(groupId), time })),
    });
  };
  const openCallEdit = (group: CallGroup) => {
    if (!canEditSavedTimes || !group.eventAt || contextSaving || management.isFetching || management.isError) return;
    updateCall.reset();
    setEditingCall({ workDate, costCenterId: selectedCenterId, groupId: group.id, groupName: group.name,
      expectedEventAt: group.eventAt, time: group.callTime || attendanceTimeInput(group.eventAt) });
  };
  const handleUpdateCallTime = () => {
    if (!editingCall || !canEditSavedTimes || contextSaving || management.isFetching || management.isError
      || editingCall.workDate !== workDate || editingCall.costCenterId !== selectedCenterId || !validTime(editingCall.time)) return;
    updateCall.mutate({ workDate: editingCall.workDate, costCenterId: editingCall.costCenterId,
      groupId: editingCall.groupId, time: editingCall.time, expectedEventAt: editingCall.expectedEventAt });
  };

  return <div className="mx-auto max-w-5xl space-y-6" dir={direction}>
    <header>
      <h1 className="flex items-center gap-2 text-2xl font-bold"><Clock className="h-6 w-6 text-primary" />{copy.title}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{copy.subtitle}</p>
    </header>

    <Card><CardContent className="grid gap-4 pt-5 sm:grid-cols-2">
      <div className="space-y-2"><Label htmlFor="call-work-date">{copy.workDay}</Label>
        <CallDatePicker id="call-work-date" value={workDate} min={startLimit || undefined} max={today || undefined}
          disabled={contextSaving || !today} onValueChange={setWorkDate} />
        {!!workDate && !dateAllowed && !!today && <p className="text-xs text-destructive">{interpolate(copy.dateRangeHint, { from: startLimit, to: today })}</p>}
      </div>
      <div className="space-y-2"><Label htmlFor={roleCenter ? 'call-center-tab' : 'call-cost-center'}>{copy.costCenter}</Label>
        {roleCenter ? <div role="tablist" aria-label={copy.operatingCenter} className="inline-flex h-10 items-center rounded-lg bg-muted p-1">
          <Button id="call-center-tab" type="button" role="tab" aria-label={roleCenterLabel} aria-selected="true" aria-controls="call-center-content"
            variant="secondary" className="h-8 min-w-28 bg-background shadow-sm">{roleCenterLabel}</Button>
        </div> : <Select dir={direction} value={costCenterId} onValueChange={setCostCenterId} disabled={contextSaving || !scopeReady}>
          <SelectTrigger id="call-cost-center" className="w-full"><SelectValue placeholder={copy.selectCenter} /></SelectTrigger>
          <SelectContent>{visibleCenters.map(center => <SelectItem key={center.id} value={String(center.id)}>{displayName(center.name)}</SelectItem>)}</SelectContent>
        </Select>}
        {scopeReady && visibleCenters.length === 0 && <p className="text-xs text-muted-foreground">{roleCenter ? interpolate(copy.noAssignedCenter, { center: roleCenterLabel }) : copy.noCenters}</p>}
      </div>
    </CardContent></Card>
    {(operationalDay.isError || centers.isError || (isScoped && userCenters.isError)) &&
      <p role="alert" className="rounded-lg border border-destructive/20 p-4 text-sm text-destructive">{copy.contextLoadError}</p>}

    <div id="call-center-content" role={roleCenter ? 'tabpanel' : undefined} aria-labelledby={roleCenter ? 'call-center-tab' : undefined}>
    <Tabs dir={direction} value={activeTab} onValueChange={setTab}>
      <TabsList className="max-w-full h-auto flex-wrap">
        <TabsTrigger value="manage"><Clock />{copy.manage}</TabsTrigger>
        {canViewArchive && <TabsTrigger value="archive"><Archive />{copy.archive}</TabsTrigger>}
        {canViewSummary && <TabsTrigger value="summary"><Users />{copy.summary}</TabsTrigger>}
      </TabsList>
      <TabsContent value="manage" className="mt-4 space-y-4">
        {!selectedCenterId ? <Card><CardContent className="py-10 text-center text-muted-foreground">{roleCenter ? interpolate(copy.noCenterGroups, { center: roleCenterLabel }) : copy.selectCenterGroups}</CardContent></Card>
          : !dateAllowed ? null
          : management.isLoading ? <Card><CardContent className="py-10 text-center text-muted-foreground">{copy.loadingGroups}</CardContent></Card>
          : management.isError ? <Card><CardContent className="space-y-3 py-8 text-center"><p role="alert" className="text-destructive">{errorMessage(management.error.message, copy.loadCallsError)}</p><Button variant="outline" onClick={() => void management.refetch()}><RefreshCw className="h-4 w-4" />{copy.retry}</Button></CardContent></Card>
          : groups.length === 0 ? <Card><CardContent className="py-10 text-center text-muted-foreground">{copy.noGroups}</CardContent></Card>
          : <Card>
            <CardHeader className="border-b"><CardTitle className="flex items-center gap-2 text-base"><Clock className="h-5 w-5 text-primary" />{copy.setCallTime}<Badge variant="outline" className="ms-auto">{workDate}</Badge></CardTitle></CardHeader>
            <CardContent className="space-y-6 pt-6">
              <div className="grid gap-5 sm:grid-cols-2">
                <div className="space-y-2"><Label htmlFor="common-call-time">{copy.commonTime}</Label><CallTimePicker id="common-call-time" className="h-12 text-lg" value={commonTime} disabled={editingDisabled} onValueChange={setCommonTime} />
                  <p className="text-xs text-muted-foreground">{copy.commonTimeHint}</p>
                </div>
                <div className="space-y-2"><Label id="call-group-label">{copy.groups}</Label>
                  <Popover open={groupPickerOpen} onOpenChange={setGroupPickerOpen}>
                    <PopoverTrigger asChild><Button variant="outline" role="combobox" aria-labelledby="call-group-label" aria-expanded={groupPickerOpen} disabled={contextSaving} className="h-12 w-full justify-between font-normal"><span className="flex items-center gap-2"><Users className="h-4 w-4 text-muted-foreground" />{selectedGroup ? displayName(selectedGroup.name) : copy.allGroups}{!selectedGroup && <Badge variant="secondary">{groups.length}</Badge>}</span><ChevronsUpDown className="h-4 w-4 text-muted-foreground" /></Button></PopoverTrigger>
                    <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-0" align="start" dir={direction}>
                      <Command shouldFilter={false}><CommandList><CommandGroup heading={copy.chooseExceptionGroup}>
                        <CommandItem value="all" onSelect={() => { setSelectedGroupId('all'); setGroupPickerOpen(false); }} className="justify-between"><span className="flex items-center gap-2"><Check className={`h-4 w-4 ${selectedGroupId === 'all' ? 'opacity-100' : 'opacity-0'}`} />{copy.allGroups}</span><span className="text-xs text-muted-foreground">{unsavedGroups.length === 0 ? copy.timesSaved : timeLabel(commonTime)}</span></CommandItem>
                        {groups.map(group => <CommandItem key={group.id} value={String(group.id)} onSelect={() => { setSelectedGroupId(String(group.id)); setGroupPickerOpen(false); }} className="justify-between gap-3 py-3">
                          <span className="flex min-w-0 items-center gap-2"><Check className={`h-4 w-4 shrink-0 ${selectedGroupId === String(group.id) ? 'opacity-100' : 'opacity-0'}`} /><span className="truncate">{displayName(group.name)}</span></span>
                          <span className="flex shrink-0 items-center gap-2 text-xs">{group.eventAt ? canEditSavedTimes ? <Check aria-label={savedCallTimeLabel} className="h-3.5 w-3.5 text-muted-foreground" /> : <LockKeyhole aria-label={savedCallTimeLabel} className="h-3.5 w-3.5 text-muted-foreground" /> : exceptions[group.id] !== undefined && exceptions[group.id] !== commonTime ? <span className="text-amber-600">{copy.exception}</span> : null}<span className="rounded bg-muted px-2 py-1">{timeLabel(resolvedTime(group))}</span></span>
                        </CommandItem>)}
                      </CommandGroup></CommandList></Command>
                    </PopoverContent>
                  </Popover><p className="text-xs text-muted-foreground">{copy.exceptionHint}</p>
                </div>
              </div>
              {selectedGroup && <section className="rounded-xl border border-primary/15 bg-primary/[0.03] p-4" aria-labelledby="exception-heading">
                <h2 id="exception-heading" className="mb-3 text-sm font-semibold">{interpolate(copy.specialTime, { group: displayName(selectedGroup.name) })}</h2>
                <div className="flex flex-wrap items-end gap-4"><div className="w-full space-y-2 sm:w-60"><Label htmlFor="group-exception-time">{copy.groupCallTime}</Label><CallTimePicker id="group-exception-time" value={resolvedTime(selectedGroup)} disabled={!!selectedGroup.eventAt || editingDisabled} onValueChange={value => setExceptions(previous => ({ ...previous, [selectedGroup.id]: value }))} /></div>
                  {!selectedGroup.eventAt && <Button variant="ghost" disabled={editingDisabled || exceptions[selectedGroup.id] === undefined} onClick={() => setExceptions(previous => { const next = { ...previous }; delete next[selectedGroup.id]; return next; })}>{copy.useCommonTime}</Button>}
                  {!!selectedGroup.eventAt && canEditSavedTimes && <Button variant="outline" disabled={contextSaving || management.isFetching || management.isError} onClick={() => openCallEdit(selectedGroup)}><Pencil className="h-4 w-4" />{copy.editSavedCallTime}</Button>}
                </div>
                {selectedGroup.eventAt ? <><p className="mt-3 flex items-center gap-1 text-xs text-muted-foreground">{canEditSavedTimes ? <Check className="h-3.5 w-3.5" /> : <LockKeyhole className="h-3.5 w-3.5" />}{savedCallTimeLabel} — {copy.recordedBy}: {displayName(selectedGroup.actorName || '-')}</p>{canEditSavedTimes && <p className="mt-2 text-xs text-muted-foreground">{copy.editCallNoPayrollHint}</p>}</> : <p className="mt-3 text-xs text-muted-foreground">{copy.onlyGroupChanges}</p>}
              </section>}
              <div className="flex flex-wrap items-center justify-between gap-4 border-t pt-4">
                <p className="text-xs leading-6 text-muted-foreground">{savedCount > 0 && `${interpolate(copy.savedGroupsCount, { count: savedCount })} · `}{interpolate(copy.unsavedGroupsCount, { count: unsavedGroups.length })}{exceptionCount > 0 && ` · ${interpolate(copy.exceptionCount, { count: exceptionCount })}`}</p>
                <Button onClick={handleSave} disabled={editingDisabled || !validTime(commonTime) || hasInvalidException || !unsavedGroups.length}><Save className="h-4 w-4" />{save.isPending ? copy.saving : copy.saveCalls}</Button>
              </div>
              {!canSave && <p className="text-xs text-muted-foreground">{unsavedGroups.length === 0 ? canEditSavedTimes ? copy.allCallTimesSavedAdmin : copy.allTimesFinal : copy.callsReadOnly}</p>}
            </CardContent>
          </Card>}
        {contextReady && closingType && management.data && groups.length > 0 && <GroupDepartureTimesEditor
          key={`${workDate}:${selectedCenterId}`}
          workDate={workDate}
          groups={groups}
          records={management.data.departureRecords || []}
          canSave={!!management.data.canSaveDepartures}
          disabled={contextSaving || management.isFetching || management.isError}
          isPending={saveDepartures.isPending}
          onSave={draft => saveDepartures.mutate({ ...draft, workDate, costCenterId: selectedCenterId })}
        />}
        {contextReady && closingType && !management.isLoading && !management.isError && management.data && <Card>
          <CardHeader className="border-b"><CardTitle className="flex items-center gap-2 text-base"><Clock className="h-5 w-5 text-primary" />{closingLabel}<Badge variant="outline" className="ms-auto">{workDate}</Badge></CardTitle></CardHeader>
          <CardContent className="space-y-3 pt-6">
            <div className="flex flex-wrap items-end gap-4">
              <div className="w-full space-y-2 sm:w-60"><Label htmlFor="center-closing-time">{closingLabel}</Label>
                <CallTimePicker id="center-closing-time" value={closingRecord ? attendanceTimeInput(closingRecord.eventAt) : closingTime}
                  disabled={closingEditingDisabled} onValueChange={setClosingTime} />
              </div>
              {!closingRecord && canRecordClosingTime && <Button onClick={handleSaveClosing} disabled={closingEditingDisabled || !validTime(closingTime)}><Save className="h-4 w-4" />{saveClosing.isPending ? copy.saving : copy.saveClosing}</Button>}
            </div>
            {closingRecord ? <p className="flex items-center gap-1 text-xs text-muted-foreground"><LockKeyhole className="h-3.5 w-3.5" />{timeLabel(attendanceTimeInput(closingRecord.eventAt))} · {copy.finalSaved} — {copy.recordedBy}: {displayName(closingRecord.actorName || '-')}</p>
              : <p className="text-xs text-muted-foreground">{canRecordClosingTime ? copy.closingHint : copy.closingReadOnly}</p>}
          </CardContent>
        </Card>}
        {contextReady && closingType === 'games_closed' && !management.isLoading && !management.isError && management.data && <div className="grid gap-4 sm:grid-cols-2">
          {tolanClosingTypes.map(type => {
            const record = management.data.tolanClosingRecords?.find(record => record.eventType === type);
            const fieldDisabled = contextSaving || management.isFetching || !canRecordClosingTime || !!record;
            return <Card key={type}>
              <CardHeader className="border-b"><CardTitle className="flex items-center gap-2 text-base"><Clock className="h-5 w-5 text-primary" />{tolanClosingLabel(type)}<Badge variant="outline" className="ms-auto">{workDate}</Badge></CardTitle></CardHeader>
              <CardContent className="space-y-3 pt-6">
                <div className="space-y-2"><Label htmlFor={`tolan-${type}-time`}>{tolanClosingLabel(type)}</Label>
                  <CallTimePicker id={`tolan-${type}-time`} value={record ? attendanceTimeInput(record.eventAt) : tolanClosingTimes[type]}
                    disabled={fieldDisabled} onValueChange={value => setTolanClosingTimes(previous => ({ ...previous, [type]: value }))} />
                </div>
                {!record && canRecordClosingTime && <Button onClick={() => handleSaveTolanClosing(type)} disabled={fieldDisabled || !validTime(tolanClosingTimes[type])}><Save className="h-4 w-4" />{saveTolanClosing.isPending && saveTolanClosing.variables?.type === type ? copy.saving : copy.saveClosing}</Button>}
                {record ? <p className="flex items-center gap-1 text-xs text-muted-foreground"><LockKeyhole className="h-3.5 w-3.5" />{timeLabel(attendanceTimeInput(record.eventAt))} · {copy.finalSaved} — {copy.recordedBy}: {displayName(record.actorName || '-')}</p>
                  : <p className="text-xs text-muted-foreground">{canRecordClosingTime ? copy.closingHint : copy.closingReadOnly}</p>}
              </CardContent>
            </Card>;
          })}
        </div>}
      </TabsContent>
      {canViewArchive && <TabsContent value="archive" className="mt-4 space-y-4">
        <Card><CardHeader><CardTitle className="text-base">{copy.archiveTitle}</CardTitle></CardHeader><CardContent className="grid gap-4 sm:grid-cols-2"><div className="space-y-2"><Label htmlFor="calls-archive-start">{copy.archiveFrom}</Label><CallDatePicker id="calls-archive-start" min={startLimit || undefined} max={today || undefined} value={archiveStart} onValueChange={setArchiveStart} /></div><div className="space-y-2"><Label htmlFor="calls-archive-end">{copy.archiveTo}</Label><CallDatePicker id="calls-archive-end" min={archiveStart || startLimit || undefined} max={today || undefined} value={archiveEnd} onValueChange={setArchiveEnd} /></div></CardContent></Card>
        {!selectedCenterId ? <p className="py-6 text-center text-sm text-muted-foreground">{copy.selectCenterArchive}</p>
          : !archiveDatesAllowed ? <p role="alert" className="text-sm text-destructive">{copy.invalidArchiveRange}</p>
          : history.isError ? <div className="space-y-3 rounded-lg border p-5 text-center"><p role="alert" className="text-sm text-destructive">{errorMessage(history.error.message, copy.loadArchiveError)}</p><Button variant="outline" onClick={() => void history.refetch()}>{copy.retry}</Button></div>
          : <Card><CardContent className="pt-5"><Table><TableHeader><TableRow><TableHead className="text-start">{copy.workDay}</TableHead><TableHead className="text-start">{copy.group}</TableHead><TableHead className="text-start">{copy.callTime}</TableHead><TableHead className="text-start">{copy.recordedBy}</TableHead></TableRow></TableHeader><TableBody>
            {history.isLoading ? <TableRow><TableCell colSpan={4} className="py-8 text-center text-muted-foreground">{copy.loadingArchive}</TableCell></TableRow> : (history.data || []).map(record => <TableRow key={record.id}><TableCell>{record.workDate}</TableCell><TableCell>{displayName(record.groupName || '-')}</TableCell><TableCell className="font-medium">{timeLabel(attendanceTimeInput(record.eventAt))}</TableCell><TableCell>{displayName(record.actorName || '-')}</TableCell></TableRow>)}
            {!history.isLoading && !history.data?.length && <TableRow><TableCell colSpan={4} className="py-8 text-center text-muted-foreground">{copy.noArchive}</TableCell></TableRow>}
          </TableBody></Table></CardContent></Card>}
      </TabsContent>}
      {canViewSummary && <TabsContent value="summary" className="mt-4">
        {!closingType ? <p className="py-6 text-center text-muted-foreground">{copy.summaryCenter}</p>
          : contextReady && activeTab === 'summary' && <GroupCallSummary key={`${user?.id}-${selectedCenterId}-${workDate}`}
              workDate={workDate} costCenterId={selectedCenterId} brand={closingType === 'games_closed' ? 'tolan' : 'malqa'} />}
      </TabsContent>}
    </Tabs>
    </div>
    <Dialog open={!!editingCall && userRole === 'super_admin'} onOpenChange={open => { if (!open && !updateCall.isPending) setEditingCall(null); }}>
      <DialogContent dir={direction} showCloseButton={!updateCall.isPending}
        onInteractOutside={event => { if (updateCall.isPending) event.preventDefault(); }}
        onEscapeKeyDown={event => { if (updateCall.isPending) event.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>{copy.editSavedCallTime}</DialogTitle>
          <DialogDescription>{editingCall && interpolate(copy.editCallDetails, { group: displayName(editingCall.groupName), date: editingCall.workDate })}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Label htmlFor="edit-saved-call-time">{copy.groupCallTime}</Label>
          <CallTimePicker id="edit-saved-call-time" value={editingCall?.time || ''} disabled={updateCall.isPending}
            onValueChange={time => setEditingCall(previous => previous ? { ...previous, time } : previous)} />
          <p className="text-xs leading-6 text-muted-foreground">{copy.editCallNoPayrollHint}</p>
          {updateCall.error && <p role="alert" className="text-sm text-destructive">{errorMessage(updateCall.error.message, copy.updateCallTimeError)}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={updateCall.isPending} onClick={() => setEditingCall(null)}>{copy.cancelEdit}</Button>
          <Button disabled={contextSaving || management.isFetching || management.isError || !canEditSavedTimes
            || !editingCall || !validTime(editingCall.time) || editingCall.time === attendanceTimeInput(editingCall.expectedEventAt)}
            onClick={handleUpdateCallTime}><Save className="h-4 w-4" />{updateCall.isPending ? copy.saving : copy.saveCallTimeChange}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
