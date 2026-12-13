import { useEffect, useState } from 'react';
import { Fingerprint, Loader2, Search, Users } from 'lucide-react';
import { trpc } from '@/lib/trpc';
import BiometricSourceLinkPicker from '@/components/BiometricSourceLinkPicker';
import WorkerPhotoPreview from '@/components/WorkerPhotoPreview';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

function normalizeWorkerCode(value: string) {
  return value.replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) - (digit >= '۰' ? '۰' : '٠').charCodeAt(0))).trim();
}

export default function GuardWorkersLookup() {
  const [search, setSearch] = useState('');
  const [code, setCode] = useState('');
  const normalizedCode = normalizeWorkerCode(search);

  useEffect(() => {
    const timer = window.setTimeout(() => setCode(normalizedCode), 250);
    return () => window.clearTimeout(timer);
  }, [search, normalizedCode]);

  const lookup = trpc.workers.guardLookup.useQuery({ code }, {
    enabled: Boolean(code) && code === normalizedCode,
    retry: false,
    staleTime: 0,
    placeholderData: undefined,
  });
  // Hiding the old result on every edit also unmounts any open linking dialog.
  const resultIsCurrent = Boolean(code) && code === normalizedCode;
  const worker = resultIsCurrent && !lookup.isFetching && !lookup.error ? lookup.data?.worker : undefined;
  const mode = trpc.workers.sourceBiometricMode.useQuery(undefined, {
    enabled: Boolean(worker),
    retry: false,
    staleTime: 0,
  });
  const sourceLink = worker?.sourceBiometricLink;
  const legacyCode = worker?.biometricPersonCode?.trim();
  const isLinked = Boolean(legacyCode) || sourceLink?.state === 'linked' || Boolean(sourceLink?.links.length);
  const linkStateKnown = sourceLink?.state === 'unlinked' || sourceLink?.state === 'linked';
  const canAddLink = Boolean(worker && worker.status === 'active' && !isLinked && linkStateKnown
    && !mode.isFetching && !mode.error && mode.data?.enabled);
  const searching = Boolean(normalizedCode) && (!resultIsCurrent || lookup.isLoading || lookup.isFetching);

  return <div className="mx-auto w-full max-w-4xl space-y-6 p-4 sm:p-6" dir="rtl">
      <h1 className="flex items-center gap-2 text-2xl font-semibold"><Users className="h-6 w-6" />العمال</h1>
      <form className="max-w-xl space-y-2" autoComplete="off" onSubmit={event => {
        event.preventDefault();
        setCode(normalizedCode);
      }}>
        <Label htmlFor="guard-worker-code">البحث برقم العامل</Label>
        <div className="relative">
          <Search aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input id="guard-worker-code" value={search} inputMode="numeric" className="h-11 pr-10"
            placeholder="اكتب رقم العامل…" aria-controls="guard-worker-result"
            onChange={event => { setSearch(event.target.value); setCode(''); }} />
        </div>
      </form>

      <div id="guard-worker-result" aria-live="polite" aria-busy={searching}>
        {searching ? <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />جارٍ البحث عن العامل…</p>
          : resultIsCurrent && lookup.error ? <p role="alert" className="text-sm text-destructive">تعذر البحث عن العامل. حاول إدخال الرقم مرة أخرى.</p>
          : resultIsCurrent && lookup.data?.worker === null ? <p className="text-sm text-muted-foreground">لم يتم العثور على عامل بهذا الرقم.</p>
          : worker ? <Card className="overflow-hidden">
            <CardHeader className="flex flex-row items-center gap-3 space-y-0">
              {worker.photoUrl ? <WorkerPhotoPreview key={worker.id} src={worker.photoUrl} workerName={worker.fullName}
                className="h-14 w-14" roundedClassName="rounded-full" />
                : <Avatar className="h-14 w-14"><AvatarFallback>{worker.fullName.trim().slice(0, 2)}</AvatarFallback></Avatar>}
              <div><h2 className="text-lg font-semibold">{worker.fullName}</h2><p className="text-sm text-muted-foreground">رقم العامل <bdi>{worker.code}</bdi></p></div>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-3">
              <div><p className="mb-1 text-xs text-muted-foreground">المجموعة</p><p className="text-sm">{worker.groupName || 'غير محددة'}</p></div>
              <div><p className="mb-1 text-xs text-muted-foreground">الحالة</p><Badge variant={worker.status === 'active' ? 'default' : 'secondary'}>{worker.status === 'active' ? 'نشط' : worker.status === 'archived' ? 'مؤرشف' : 'غير نشط'}</Badge></div>
              <div><p className="mb-1 text-xs text-muted-foreground">البصمة</p><Badge variant={isLinked ? 'default' : 'secondary'}>{isLinked ? 'مربوط' : linkStateKnown ? 'غير مربوط' : 'تعذر التحقق'}</Badge></div>
            </CardContent>
            <div className="border-t p-4 sm:p-6">
              {canAddLink ? <BiometricSourceLinkPicker key={worker.id} guardOnly workerId={worker.id} workerName={worker.fullName}
                legacyPersonCode={worker.biometricPersonCode} onLinked={async () => { await lookup.refetch(); }} />
                : <div className="space-y-2">
                  <p className="flex items-center gap-2 text-sm font-semibold"><Fingerprint className="h-4 w-4" />الربط مع نظام البصمة</p>
                  {isLinked ? <div className="space-y-1 text-sm text-muted-foreground"><p>مربوط</p>
                    {sourceLink?.links.map((link, index) => <p key={`${link.deviceUserId}-${index}`}>{link.displayName || 'مستخدم الجهاز'} · <bdi>{link.deviceUserId}</bdi></p>)}
                    {legacyCode && <p>رقم البصمة: <bdi>{legacyCode}</bdi></p>}
                  </div> : worker.status !== 'active' ? <p className="text-sm text-muted-foreground">الربط متاح للعمال النشطين فقط.</p>
                    : mode.isLoading || mode.isFetching ? <p className="text-sm text-muted-foreground">جارٍ التحقق من توفر الربط…</p>
                    : mode.error || !linkStateKnown ? <p role="alert" className="text-sm text-destructive">تعذر التحقق من حالة الربط. الربط غير متاح حاليًا.</p>
                    : <p className="text-sm text-muted-foreground">الربط بالبصمة غير متاح حاليًا.</p>}
                </div>}
            </div>
          </Card> : null}
      </div>
    </div>;
}
