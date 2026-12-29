import React, { useEffect, useState } from 'react';
import { Download, RefreshCw, CheckCircle2, AlertCircle, X } from 'lucide-react';

interface UpdateStatusPayload {
  status: 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error' | 'dev-mode';
  version?: string;
  percent?: number;
  message?: string;
}

interface DesktopAPI {
  isDesktop: boolean;
  getAppVersion: () => Promise<string>;
  checkForUpdates: () => Promise<{ status: string; version?: string; message?: string }>;
  downloadUpdate: () => Promise<{ status: string; message?: string }>;
  installUpdate: () => Promise<boolean>;
  onUpdateStatus: (callback: (payload: UpdateStatusPayload) => void) => () => void;
}

declare global {
  interface Window {
    desktopAPI?: DesktopAPI;
  }
}

export const UpdateBanner: React.FC = () => {
  const [update, setUpdate] = useState<UpdateStatusPayload | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const api = window.desktopAPI;
    if (!api?.isDesktop) return;

    const unsubscribe = api.onUpdateStatus((payload) => {
      if (payload.status === 'not-available' || payload.status === 'checking') {
        return;
      }
      setDismissed(false);
      setUpdate(payload);
    });

    return () => {
      unsubscribe?.();
    };
  }, []);

  if (!window.desktopAPI?.isDesktop || !update || dismissed) {
    return null;
  }

  return (
    <div className="bg-blue-600 text-white px-4 py-2 text-xs font-semibold flex flex-wrap items-center justify-between gap-2 shadow-sm">
      <div className="flex items-center gap-2">
        {update.status === 'downloading' && (
          <>
            <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span>Downloading update... {update.percent ?? 0}%</span>
          </>
        )}
        {update.status === 'available' && (
          <>
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>Update {update.version ? `v${update.version}` : ''} available — downloading in background...</span>
          </>
        )}
        {update.status === 'downloaded' && (
          <>
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>Update {update.version ? `v${update.version}` : ''} is ready to install!</span>
          </>
        )}
        {update.status === 'error' && (
          <>
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span className="max-w-3xl break-words">
              Update check failed: {(update.message || 'Please try again later.').split('\n')[0].slice(0, 200)}
            </span>
          </>
        )}
      </div>

      <div className="flex items-center gap-2">
        {update.status === 'downloaded' && (
          <button
            type="button"
            onClick={() => window.desktopAPI?.installUpdate()}
            className="px-3 py-1 rounded-lg bg-white text-blue-700 hover:bg-blue-50 font-bold transition-colors cursor-pointer"
          >
            Restart & Update
          </button>
        )}
        <button
          type="button"
          onClick={() => setDismissed(true)}
          className="p-1 rounded hover:bg-white/20 transition-colors cursor-pointer"
          title="Dismiss"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
