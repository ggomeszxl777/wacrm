'use client';

import { useEffect, useState, useCallback } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  QrCode,
  Smartphone,
  WifiOff,
  CheckCircle2,
  Loader2,
  X,
  Phone,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

type BaileysStatus =
  | 'disconnected'
  | 'connecting'
  | 'qr_ready'
  | 'connected'
  | 'logged_out';

interface GatewayStatus {
  status: BaileysStatus;
  phoneNumber: string | null;
  qrDataUrl: string | null;
  lastDisconnectCode: number | null;
  lastDisconnectReason: string | null;
}

interface WhatsAppConnectionStatusProps {
  compact?: boolean;
}

export function WhatsAppConnectionStatus({
  compact = false,
}: WhatsAppConnectionStatusProps = {}) {
  const t = useTranslations('Inbox.page.whatsapp');
  const [status, setStatus] = useState<GatewayStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [qrOpen, setQrOpen] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/whatsapp-baileys/status', {
        cache: 'no-store',
      });
      if (!res.ok) {
        setStatus(null);
        return;
      }
      const data = (await res.json()) as GatewayStatus;
      setStatus(data);
    } catch {
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') fetchStatus();
    }, 20000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') fetchStatus();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fetchStatus]);

  const handleAction = useCallback(
    async (endpoint: 'connect' | 'disconnect' | 'logout' | 'restart') => {
      setActionLoading(true);
      try {
        const res = await fetch(`/api/whatsapp-baileys/${endpoint}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          toast.error(payload.error || `Falha ao ${endpoint}`);
          return;
        }
        await fetchStatus();
        toast.success(
          endpoint === 'connect'
            ? t('connecting')
            : endpoint === 'disconnect'
              ? t('disconnected')
              : endpoint === 'logout'
                ? t('loggedOut')
                : t('restarted'),
        );
      } catch {
        toast.error(t('actionFailed'));
      } finally {
        setActionLoading(false);
      }
    },
    [fetchStatus, t],
  );

  const isConnected = status?.status === 'connected';
  const displayStatus = status?.status ?? 'disconnected';
  const needsQr = status?.status === 'qr_ready' || status?.status === 'disconnected';

  if (compact) {
    if (loading || !status) return null;

    const statusLabel =
      displayStatus === 'connected'
        ? t('connected', { phone: status.phoneNumber ?? '' })
        : displayStatus === 'qr_ready'
          ? t('qrReady')
          : displayStatus === 'connecting'
            ? t('connecting')
            : t('disconnected');

    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        {displayStatus === 'connected' ? (
          <CheckCircle2 className="size-3.5 text-emerald-400" />
        ) : displayStatus === 'qr_ready' ? (
          <Phone className="size-3.5 text-amber-400" />
        ) : displayStatus === 'connecting' ? (
          <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
        ) : (
          <WifiOff className="size-3.5 text-muted-foreground" />
        )}
        {statusLabel}
      </span>
    );
  }

  // Not connected — show status banner + connect button
  if (!isConnected) {
    return (
      <div className="space-y-3">
        <div
          className={cn(
            'flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium',
            displayStatus === 'connecting'
              ? 'border-amber-500/20 bg-amber-500/10 text-amber-400'
              : displayStatus === 'qr_ready'
                ? 'border-amber-500/20 bg-amber-500/10 text-amber-400'
                : displayStatus === 'logged_out'
                  ? 'border-red-500/20 bg-red-500/10 text-red-400'
                  : 'border-red-500/20 bg-red-500/10 text-red-400',
          )}
        >
          {displayStatus === 'connecting' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
          ) : displayStatus === 'qr_ready' ? (
            <Phone className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <WifiOff className="h-3.5 w-3.5 shrink-0" />
          )}
          <span>
            {displayStatus === 'connecting'
              ? t('connecting')
              : displayStatus === 'qr_ready'
                ? t('qrReady')
                : displayStatus === 'logged_out'
                  ? t('loggedOut')
                  : t('disconnected')}
          </span>
          {!actionLoading && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => handleAction('connect')}
              className="ml-auto text-xs text-amber-400 hover:text-amber-300"
            >
              {t('connectButton')}
            </Button>
          )}
          {status?.lastDisconnectReason && (
            <span className="ml-1 text-[10px] opacity-80">
              — {status?.lastDisconnectReason}
            </span>
          )}
        </div>

        <button
          onClick={() => setQrOpen(true)}
          disabled={!needsQr || actionLoading}
          className={cn(
            'inline-flex h-8 w-8 items-center justify-center rounded-md border border-border bg-card text-muted-foreground hover:text-foreground disabled:opacity-50',
            needsQr && 'border-amber-500 text-amber-400 hover:bg-amber-50',
          )}
          aria-label={t('showQrCode')}
          title={t('showQrCode')}
        >
          <Phone className="h-4 w-4" />
        </button>

        <Dialog open={qrOpen} onOpenChange={setQrOpen}>
          <DialogContent className="sm:max-w-[360px]">
            <DialogHeader>
              <DialogTitle>{t('qrCodeTitle')}</DialogTitle>
              <DialogDescription>{t('qrCodeDescription')}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col items-center justify-center gap-3 p-4">
              {status?.qrDataUrl ? (
                <img
                  src={status?.qrDataUrl ?? ''}
                  alt={t('qrCodeAlt')}
                  className="max-w-xs h-auto rounded-lg border border-border bg-white"
                />
              ) : (
                <div className="flex flex-col items-center justify-center gap-2 text-muted-foreground">
                  <QrCode className="h-12 w-12 opacity-50" />
                  <p className="text-xs">{t('qrNotAvailable')}</p>
                </div>
              )}
              <p className="text-xs text-muted-foreground text-center">
                {t('qrScanInstructions')}
              </p>
            </div>
            <DialogDescription className="mt-4 text-xs text-muted-foreground">
              {t('qrIsSingleUse')}
            </DialogDescription>
          </DialogContent>
        </Dialog>
      </div>
    );
  }

  // Connected — show phone + disconnect
  if (isConnected && status) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3 py-2">
        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
        <span className="text-xs font-medium text-emerald-400">
          {t('connected', { phone: status.phoneNumber ?? '' })}
        </span>
        {!actionLoading && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => handleAction('disconnect')}
            className="ml-auto text-xs text-emerald-400 hover:text-emerald-300"
          >
            {t('disconnectButton')}
          </Button>
        )}
        {actionLoading && (
          <Button variant="ghost" size="sm" disabled className="text-xs">
            <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
          </Button>
        )}
      </div>
    );
  }

  // Loading or unknown state
  if (loading || !status) {
    return null;
  }

  return null;
}
