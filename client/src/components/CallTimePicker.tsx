import { useEffect, useState } from 'react';
import { Clock } from 'lucide-react';
import { useLanguage } from '@/contexts/LanguageContext';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

type Period = 'AM' | 'PM';
export type CallTimePickerProps = {
  id: string;
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
};

const hours = Array.from({ length: 12 }, (_, index) => String(index + 1).padStart(2, '0'));
const minutes = Array.from({ length: 60 }, (_, index) => String(index).padStart(2, '0'));
const isTime = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const text = {
  ar: { title: 'اختيار الوقت', hours: 'الساعات', minutes: 'الدقائق', period: 'الفترة', apply: 'تطبيق', clear: 'مسح', cancel: 'إلغاء', chooseHours: 'اختيار الساعات من القائمة', chooseMinutes: 'اختيار الدقائق من القائمة', invalidTime: 'أدخل الساعات من 1 إلى 12 والدقائق من 00 إلى 59.' },
  en: { title: 'Select time', hours: 'Hours', minutes: 'Minutes', period: 'Period', apply: 'Apply', clear: 'Clear', cancel: 'Cancel', chooseHours: 'Choose hours from the list', chooseMinutes: 'Choose minutes from the list', invalidTime: 'Enter hours from 1 to 12 and minutes from 00 to 59.' },
};

function validPart(value: string, minimum: number, maximum: number) {
  return /^\d{1,2}$/.test(value) && Number(value) >= minimum && Number(value) <= maximum;
}

function latinDigits(value: string) {
  return value.replace(/[\u0660-\u0669]/g, digit => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, digit => String(digit.charCodeAt(0) - 0x06f0));
}

function timeParts(value: string): { hour: string; minute: string; period: Period } {
  if (!isTime(value)) return { hour: '12', minute: '00', period: 'AM' };
  const hour = Number(value.slice(0, 2));
  return { hour: String(hour % 12 || 12).padStart(2, '0'), minute: value.slice(3), period: hour < 12 ? 'AM' : 'PM' };
}

/** Displays ASCII digits and AM/PM while retaining the existing 24-hour API value. */
export function CallTimePicker({ id, value, onValueChange, disabled = false, className }: CallTimePickerProps) {
  const { language, isRTL } = useLanguage();
  const copy = text[language];
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(() => timeParts(value));
  const parts = timeParts(value);
  const validHour = validPart(draft.hour, 1, 12);
  const validMinute = validPart(draft.minute, 0, 59);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (open) setDraft(timeParts(value));
  }, [value, open]);

  const changeOpen = (nextOpen: boolean) => {
    if (nextOpen && disabled) return;
    if (nextOpen) setDraft(timeParts(value));
    setOpen(nextOpen);
  };
  const apply = () => {
    if (disabled || !validPart(draft.hour, 1, 12) || !validPart(draft.minute, 0, 59)) return;
    const hour = Number(draft.hour) % 12 + (draft.period === 'PM' ? 12 : 0);
    onValueChange(`${String(hour).padStart(2, '0')}:${draft.minute.padStart(2, '0')}`);
    setOpen(false);
  };
  const editPart = (part: 'hour' | 'minute', rawValue: string) => {
    const nextValue = latinDigits(rawValue);
    if (/^\d{0,2}$/.test(nextValue)) setDraft(previous => ({ ...previous, [part]: nextValue }));
  };
  const padPart = (part: 'hour' | 'minute') => setDraft(previous => ({
    ...previous,
    [part]: validPart(previous[part], part === 'hour' ? 1 : 0, part === 'hour' ? 12 : 59)
      ? previous[part].padStart(2, '0') : previous[part],
  }));
  const clear = () => {
    if (disabled) return;
    onValueChange('');
    setOpen(false);
  };

  return <Popover open={open && !disabled} onOpenChange={changeOpen}>
    <PopoverTrigger asChild>
      <Button id={id} type="button" variant="outline" disabled={disabled} dir="ltr" lang="en-US"
        className={cn('w-full justify-start gap-2 font-normal tabular-nums', !isTime(value) && 'text-muted-foreground', className)}>
        <Clock className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span dir="ltr">{isTime(value) ? `${parts.hour}:${parts.minute} ${parts.period}` : '--:-- AM/PM'}</span>
      </Button>
    </PopoverTrigger>
    <PopoverContent align="start" dir="ltr" lang="en-US" aria-label={copy.title} className="w-80 max-w-[calc(100vw-2rem)] space-y-4">
      <div className="grid grid-cols-[1fr_1fr_1.15fr] gap-2">
        <div className="space-y-2">
          <Label htmlFor={`${id}-hours`} dir={isRTL ? 'rtl' : 'ltr'} className="block">{copy.hours}</Label>
          <div className="relative">
            <Input id={`${id}-hours`} type="text" inputMode="numeric" maxLength={2} autoComplete="off" dir="ltr" lang="en-US"
              className="pe-9 tabular-nums" value={draft.hour} disabled={disabled} aria-invalid={!validHour}
              aria-describedby={!validHour ? `${id}-time-hint` : undefined}
              onChange={event => editPart('hour', event.target.value)} onBlur={() => padPart('hour')}
              onFocus={event => event.target.select()} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); apply(); } }} />
            <Select dir="ltr" value={validHour ? draft.hour.padStart(2, '0') : ''} disabled={disabled} onValueChange={hour => setDraft(previous => ({ ...previous, hour }))}>
              <SelectTrigger aria-label={copy.chooseHours} className="absolute end-0 top-0 h-9 w-8 justify-center rounded-s-none border-0 bg-transparent px-1 shadow-none"><SelectValue className="sr-only" /></SelectTrigger>
              <SelectContent dir="ltr" lang="en-US">{hours.map(hour => <SelectItem key={hour} value={hour}>{hour}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-minutes`} dir={isRTL ? 'rtl' : 'ltr'} className="block">{copy.minutes}</Label>
          <div className="relative">
            <Input id={`${id}-minutes`} type="text" inputMode="numeric" maxLength={2} autoComplete="off" dir="ltr" lang="en-US"
              className="pe-9 tabular-nums" value={draft.minute} disabled={disabled} aria-invalid={!validMinute}
              aria-describedby={!validMinute ? `${id}-time-hint` : undefined}
              onChange={event => editPart('minute', event.target.value)} onBlur={() => padPart('minute')}
              onFocus={event => event.target.select()} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); apply(); } }} />
            <Select dir="ltr" value={validMinute ? draft.minute.padStart(2, '0') : ''} disabled={disabled} onValueChange={minute => setDraft(previous => ({ ...previous, minute }))}>
              <SelectTrigger aria-label={copy.chooseMinutes} className="absolute end-0 top-0 h-9 w-8 justify-center rounded-s-none border-0 bg-transparent px-1 shadow-none"><SelectValue className="sr-only" /></SelectTrigger>
              <SelectContent dir="ltr" lang="en-US">{minutes.map(minute => <SelectItem key={minute} value={minute}>{minute}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-period`} dir={isRTL ? 'rtl' : 'ltr'} className="block">{copy.period}</Label>
          <Select dir="ltr" value={draft.period} disabled={disabled} onValueChange={period => setDraft(previous => ({ ...previous, period: period as Period }))}>
            <SelectTrigger id={`${id}-period`} aria-label={copy.period} className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent dir="ltr" lang="en-US"><SelectItem value="AM">AM</SelectItem><SelectItem value="PM">PM</SelectItem></SelectContent>
          </Select>
        </div>
      </div>
      {(!validHour || !validMinute) && <p id={`${id}-time-hint`} role="alert" dir={isRTL ? 'rtl' : 'ltr'} className="text-xs text-destructive">{copy.invalidTime}</p>}
      <div dir={isRTL ? 'rtl' : 'ltr'} className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={clear} disabled={disabled}>{copy.clear}</Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)}>{copy.cancel}</Button>
        <Button type="button" size="sm" onClick={apply} disabled={disabled || !validHour || !validMinute}>{copy.apply}</Button>
      </div>
    </PopoverContent>
  </Popover>;
}
