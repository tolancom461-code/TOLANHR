import { useEffect, useMemo, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { arSA, enUS } from 'date-fns/locale';
import { useLanguage } from '@/contexts/LanguageContext';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Calendar } from '@/components/ui/calendar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

type Props = {
  id: string;
  value: string;
  onValueChange: (value: string) => void;
  min?: string;
  max?: string;
  disabled?: boolean;
  className?: string;
};

// These are calendar dates, not instants. Keep the selected local day intact.
function calendarDate(value: string | undefined): Date | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setHours(12, 0, 0, 0);
  date.setFullYear(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? date : undefined;
}

function dateValue(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function CallDatePicker({ id, value, onValueChange, min, max, disabled = false, className }: Props) {
  const { language, isRTL } = useLanguage();
  const direction = isRTL ? 'rtl' : 'ltr';
  const locale = language === 'ar' ? arSA : enUS;
  const intlLocale = language === 'ar' ? 'ar-SA-u-ca-gregory-nu-latn' : 'en-US-u-ca-gregory-nu-latn';
  const copy = language === 'ar'
    ? { calendar: 'اختيار التاريخ', navigation: 'التنقل بين الأشهر', previous: 'الشهر السابق', next: 'الشهر التالي', month: 'الشهر', year: 'السنة', selected: 'محدد', today: 'اليوم' }
    : { calendar: 'Choose date', navigation: 'Month navigation', previous: 'Previous month', next: 'Next month', month: 'Month', year: 'Year', selected: 'Selected', today: 'Today' };
  const dates = useMemo(() => ({ selected: calendarDate(value), min: calendarDate(min), max: calendarDate(max) }), [value, min, max]);
  const minimum = dates.min ? dateValue(dates.min) : undefined;
  const maximum = dates.max ? dateValue(dates.max) : undefined;
  const invalidBounds = !!minimum && !!maximum && minimum > maximum;
  const initialMonth = useMemo(() => {
    const candidate = dates.selected || dates.max || dates.min || new Date();
    if (!invalidBounds && dates.min && dateValue(candidate) < dateValue(dates.min)) return dates.min;
    if (!invalidBounds && dates.max && dateValue(candidate) > dateValue(dates.max)) return dates.max;
    return candidate;
  }, [dates, invalidBounds]);
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(initialMonth);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  useEffect(() => {
    if (open) setMonth(initialMonth);
  }, [initialMonth, open]);

  const monthLabel = (date: Date) => new Intl.DateTimeFormat(intlLocale, {
    calendar: 'gregory', numberingSystem: 'latn', month: 'long', year: 'numeric',
  }).format(date);
  const isDayDisabled = (date: Date) => {
    const day = dateValue(date);
    return invalidBounds || (!!minimum && day < minimum) || (!!maximum && day > maximum);
  };
  const displayValue = dates.selected
    ? `${String(dates.selected.getDate()).padStart(2, '0')}/${String(dates.selected.getMonth() + 1).padStart(2, '0')}/${String(dates.selected.getFullYear()).padStart(4, '0')}`
    : 'DD/MM/YYYY';

  return <Popover open={open && !disabled} onOpenChange={next => {
    if (disabled) return;
    if (next) setMonth(initialMonth);
    setOpen(next);
  }}>
    <PopoverTrigger asChild>
      <Button id={id} type="button" variant="outline" dir={direction} disabled={disabled}
        aria-invalid={!!value && !dates.selected ? true : undefined}
        className={cn('w-full justify-between font-normal tabular-nums', !dates.selected && 'text-muted-foreground', className)}>
        <CalendarDays aria-hidden="true" className="h-4 w-4 shrink-0" />
        <span dir="ltr">{displayValue}</span>
      </Button>
    </PopoverTrigger>
    <PopoverContent className="w-auto p-0" align="start" dir={direction}>
      <Calendar mode="single" locale={locale} lang={intlLocale} numerals="latn" dir={direction}
        aria-label={copy.calendar} captionLayout="dropdown" month={month} onMonthChange={setMonth}
        selected={dates.selected} startMonth={invalidBounds ? undefined : dates.min} endMonth={invalidBounds ? undefined : dates.max}
        disableNavigation={invalidBounds} disabled={isDayDisabled}
        onSelect={day => {
          if (disabled || !day || isDayDisabled(day)) return;
          onValueChange(dateValue(day));
          setOpen(false);
        }}
        formatters={{
          formatDay: day => String(day.getDate()),
          formatWeekdayName: day => new Intl.DateTimeFormat(intlLocale, {
            calendar: 'gregory', numberingSystem: 'latn', weekday: language === 'ar' ? 'narrow' : 'short',
          }).format(day),
          formatCaption: monthLabel,
          formatMonthDropdown: day => new Intl.DateTimeFormat(intlLocale, { calendar: 'gregory', numberingSystem: 'latn', month: 'long' }).format(day),
          formatYearDropdown: day => String(day.getFullYear()),
        }}
        labels={{
          labelNav: () => copy.navigation,
          labelGrid: monthLabel,
          labelPrevious: () => copy.previous,
          labelNext: () => copy.next,
          labelMonthDropdown: () => copy.month,
          labelYearDropdown: () => copy.year,
          labelDayButton: (day, modifiers) => [
            new Intl.DateTimeFormat(intlLocale, { calendar: 'gregory', numberingSystem: 'latn', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(day),
            modifiers.today ? copy.today : '', modifiers.selected ? copy.selected : '',
          ].filter(Boolean).join(', '),
        }} />
    </PopoverContent>
  </Popover>;
}
