import React, { useRef, useState, useEffect } from 'react';
import { QueuedFileMeta } from '../types';
import { putSingleFileToDB } from '../utils/storage';
import {
  FileText,
  Upload,
  Trash2,
  X,
  ChevronDown,
  ChevronUp,
  ChevronLeft,
  ChevronRight,
  Layers,
  Link as LinkIcon,
  Download,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Pause,
  Play,
  XCircle,
  ShieldCheck,
} from 'lucide-react';

interface DropZoneProps {
  files: QueuedFileMeta[];
  onFilesAdded: (files: QueuedFileMeta[]) => void;
  onFilesAddedAndExtractDirectly?: (files: QueuedFileMeta[]) => void;
  onFileRemoved: (fileId: string) => void;
  onClearAll: () => void;
  disabled?: boolean;
}

export const DropZone: React.FC<DropZoneProps> = ({
  files,
  onFilesAdded,
  onFilesAddedAndExtractDirectly,
  onFileRemoved,
  onClearAll,
  disabled = false,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploadSource, setUploadSource] = useState<'local' | 'url'>('local');
  const [isDragOver, setIsDragOver] = useState(false);
  const [isQueueExpanded, setIsQueueExpanded] = useState(true);

  // Queue Pagination State
  const [queuePage, setQueuePage] = useState(1);
  const [queuePageSize, setQueuePageSize] = useState<number>(25);

  // URL fetch state
  const [urlInput, setUrlInput] = useState('');
  const [isFetchingUrl, setIsFetchingUrl] = useState(false);
  const [urlStatus, setUrlStatus] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [downloadMode, setDownloadMode] = useState<'auto' | 'server' | 'browser'>(() =>
    typeof window !== 'undefined' && window.desktopAPI?.isDesktop ? 'server' : 'auto'
  );
  const [stealthMode, setStealthMode] = useState<boolean>(true);
  const [downloadConcurrency, setDownloadConcurrency] = useState<number>(6);

  // Exact URL deduplication (in-flight) & per-host circuit breaker (reset per batch, trips after 3 consecutive timeouts)
  const inFlightUrlsRef = useRef<Set<string>>(new Set());
  const timedOutHostsRef = useRef<Set<string>>(new Set());
  const hostTimeoutCountsRef = useRef<Map<string, number>>(new Map());

  // Pause / Resume / Cancel states & refs
  const isPausedRef = useRef(false);
  const isCancelledRef = useRef(false);
  const activeAbortControllersRef = useRef<Set<AbortController>>(new Set());
  const [isPaused, setIsPaused] = useState(false);

  // Loading & Download Progress state
  const [loadProgress, setLoadProgress] = useState<{
    active: boolean;
    title: string;
    current: number;
    total: number;
    percent: number;
  }>({
    active: false,
    title: '',
    current: 0,
    total: 0,
    percent: 0,
  });

  const totalQueuePages = Math.max(1, Math.ceil(files.length / queuePageSize));

  useEffect(() => {
    if (queuePage > totalQueuePages) {
      setQueuePage(totalQueuePages);
    }
  }, [queuePage, totalQueuePages]);

  const checkPauseOrCancel = async (): Promise<boolean> => {
    while (isPausedRef.current && !isCancelledRef.current) {
      await new Promise((r) => setTimeout(r, 150));
    }
    return isCancelledRef.current;
  };

  const handlePause = () => {
    isPausedRef.current = true;
    setIsPaused(true);
  };

  const handleResume = () => {
    isPausedRef.current = false;
    setIsPaused(false);
  };

  const handleCancel = () => {
    isCancelledRef.current = true;
    isPausedRef.current = false;
    activeAbortControllersRef.current.forEach((controller) => controller.abort());
    activeAbortControllersRef.current.clear();
    setIsPaused(false);
    setIsFetchingUrl(false);
    setLoadProgress((prev) => ({ ...prev, active: false }));
  };

  const processLocalFiles = async (pdfFiles: File[]) => {
    if (pdfFiles.length === 0) return;

    isPausedRef.current = false;
    isCancelledRef.current = false;
    setIsPaused(false);

    setLoadProgress({
      active: true,
      title: `Saving local PDF file(s) to storage...`,
      current: 0,
      total: pdfFiles.length,
      percent: 0,
    });

    const baseOrder = Date.now();

    for (let i = 0; i < pdfFiles.length; i++) {
      if (await checkPauseOrCancel()) break;

      const file = pdfFiles[i];
      const meta = await putSingleFileToDB(file, baseOrder + i);

      const pct = Math.round(((i + 1) / pdfFiles.length) * 100);
      setLoadProgress({
        active: true,
        title: `Queued ${i + 1} of ${pdfFiles.length}: ${file.name}`,
        current: i + 1,
        total: pdfFiles.length,
        percent: pct,
      });

      onFilesAdded([meta]);

      // Yield briefly to keep UI responsive during large batch uploads
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    setTimeout(() => {
      setLoadProgress((prev) => ({ ...prev, active: false }));
    }, 500);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!disabled) setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    if (disabled) return;

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const pdfFiles = (Array.from(e.dataTransfer.files) as File[]).filter(
        (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
      );
      if (pdfFiles.length > 0) {
        processLocalFiles(pdfFiles);
      }
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const selected = (Array.from(e.target.files) as File[]).filter(
        (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
      );
      if (selected.length > 0) {
        processLocalFiles(selected);
      }
      e.target.value = '';
    }
  };

  const sanitizeFileName = (raw: string, fallbackIdx: number): string => {
    const cleaned = raw
      .replace(/[\r\n\0]/g, '')
      .replace(/[/\\:*?"<>|]/g, '_')
      .trim();
    if (!cleaned) return `document_${Date.now()}_${fallbackIdx + 1}.pdf`;
    return cleaned.toLowerCase().endsWith('.pdf') ? cleaned : `${cleaned}.pdf`;
  };

  const extractFilenameFromResponse = (
    response: Response,
    fallbackUrl: string,
    idx: number
  ): string => {
    // 1. Server header X-PDF-Filename (already decoded via RFC 5987 on server)
    const headerName = response.headers.get('X-PDF-Filename');
    if (headerName) {
      try {
        return sanitizeFileName(decodeURIComponent(headerName), idx);
      } catch {
        return sanitizeFileName(headerName, idx);
      }
    }

    // 2. Content-Disposition with RFC 5987 filename*=UTF-8''... support
    const cd = response.headers.get('content-disposition');
    if (cd) {
      const rfc5987 = cd.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i);
      if (rfc5987?.[1]) {
        try {
          return sanitizeFileName(decodeURIComponent(rfc5987[1].trim().replace(/^"|"$/g, '')), idx);
        } catch {
          // fall through
        }
      }
      const std = cd.match(/filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i);
      const rawName = (std?.[1] || std?.[2] || '').trim();
      if (rawName) {
        return sanitizeFileName(rawName, idx);
      }
    }

    // 3. Fallback to URL path segment
    try {
      const parsed = new URL(fallbackUrl);
      const segment = parsed.pathname.split('/').filter(Boolean).pop() || '';
      if (segment) {
        return sanitizeFileName(decodeURIComponent(segment), idx);
      }
    } catch {
      // ignore
    }

    return `document_${Date.now()}_${idx + 1}.pdf`;
  };

  const verifyBlobIsPdf = async (blob: Blob, contentType: string): Promise<boolean> => {
    if (!blob || blob.size === 0) return false;
    const headBuf = await blob.slice(0, 1024).arrayBuffer();
    const headBytes = new Uint8Array(headBuf);
    const headText = new TextDecoder('latin1').decode(headBytes);
    const hasMagic = headText.includes('%PDF-');
    if (hasMagic) return true;

    const ctLower = contentType.toLowerCase();
    const trimmed = headText.trimStart().toLowerCase();
    const looksLikeHtml =
      trimmed.startsWith('<!doctype html') ||
      trimmed.startsWith('<html') ||
      trimmed.startsWith('<head') ||
      trimmed.startsWith('<body') ||
      ctLower.includes('text/html');
    return !looksLikeHtml && ctLower.includes('application/pdf');
  };

  const handleFetchUrls = async (autoExtract = false) => {
    setUrlStatus(null);
    // Parse lines/commas and trim ONLY (preserve URL casing, paths, and query params exactly)
    const candidateUrls = urlInput
      .split(/[\n,]+/)
      .map((u) => u.trim())
      .filter((u) => u.startsWith('http://') || u.startsWith('https://'));

    if (candidateUrls.length === 0) {
      setUrlStatus({
        type: 'error',
        message: 'Please enter at least one valid URL starting with http:// or https://',
      });
      return;
    }

    // Exact pre-download deduplication: within batch + already queued/completed + currently downloading
    const existingUrls = new Set<string>(
      files.map((f) => (f.sourceUrl || '').trim()).filter(Boolean)
    );
    const seenInBatch = new Set<string>();
    const rawUrls: string[] = [];
    let skippedDuplicates = 0;

    for (const url of candidateUrls) {
      if (
        seenInBatch.has(url) ||
        existingUrls.has(url) ||
        inFlightUrlsRef.current.has(url)
      ) {
        skippedDuplicates++;
        continue;
      }
      seenInBatch.add(url);
      rawUrls.push(url);
    }

    if (rawUrls.length === 0) {
      setUrlStatus({
        type: 'success',
        message: `All ${skippedDuplicates} URL(s) were skipped because they are duplicates or already queued.`,
      });
      return;
    }

    // Reserve all URLs as in-flight before spawning workers
    for (const url of rawUrls) {
      inFlightUrlsRef.current.add(url);
    }

    // Reset per-host timeout circuit breaker at the start of every fresh batch
    timedOutHostsRef.current.clear();
    hostTimeoutCountsRef.current.clear();

    isPausedRef.current = false;
    isCancelledRef.current = false;
    setIsPaused(false);
    setIsFetchingUrl(true);

    const safeConcurrency = Math.max(1, Math.min(200, Math.floor(downloadConcurrency || 6)));
    const urlConcurrency = Math.min(safeConcurrency, rawUrls.length);
    const baseOrder = Date.now();

    setLoadProgress({
      active: true,
      title: `Downloading ${rawUrls.length} PDF(s) (${urlConcurrency}x workers, ${downloadMode} mode)${skippedDuplicates > 0 ? ` • ${skippedDuplicates} duplicate(s) skipped` : ''}...`,
      current: 0,
      total: rawUrls.length,
      percent: 0,
    });

    const fetchedMetaSlots: (QueuedFileMeta | null)[] = new Array(rawUrls.length).fill(null);
    const errorsSlots: (string | null)[] = new Array(rawUrls.length).fill(null);
    let nextUrlIndex = 0;
    let completedCount = 0;
    const nonRetryableCodes = new Set(['INVALID_URL', 'NOT_A_PDF', 'EMPTY_BODY']);
    const definitiveStatuses = new Set([401, 404, 410]);

    async function fetchWorker() {
      while (true) {
        if (await checkPauseOrCancel()) break;

        const idx = nextUrlIndex++;
        if (idx >= rawUrls.length) break;

        const url = rawUrls[idx];
        const controller = new AbortController();
        activeAbortControllersRef.current.add(controller);
        let host = '';
        try {
          host = new URL(url).host.toLowerCase();
        } catch {
          // ignore
        }

        try {
          let response: Response | null = null;
          let serverErrorMsg = '';
          let skipServerDueToCircuit = downloadMode === 'browser';

          if (downloadMode === 'auto' && host && timedOutHostsRef.current.has(host)) {
            skipServerDueToCircuit = true;
          }

          // Try server proxy (in 'server' or 'auto' mode when host is not tripped)
          if (!skipServerDueToCircuit) {
            const serverRes = await fetch('/api/fetch-pdf', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url, stealth: stealthMode }),
              signal: controller.signal,
            });

            if (serverRes.ok) {
              response = serverRes;
              if (host) hostTimeoutCountsRef.current.delete(host);
            } else {
              let errorCode = 'HTTP_ERROR';
              let httpStatus = serverRes.status;
              try {
                const errJson = await serverRes.json();
                if (errJson?.error) serverErrorMsg = errJson.error;
                if (errJson?.code) errorCode = errJson.code;
                if (errJson?.httpStatus) httpStatus = errJson.httpStatus;
              } catch {
                serverErrorMsg = `HTTP ${serverRes.status}: ${serverRes.statusText}`;
              }

              // Per-host circuit breaker: trip only after 3 consecutive server timeouts on the same host
              if (errorCode === 'NETWORK_TIMEOUT' && host) {
                const nextCount = (hostTimeoutCountsRef.current.get(host) || 0) + 1;
                hostTimeoutCountsRef.current.set(host, nextCount);
                if (nextCount >= 3) {
                  timedOutHostsRef.current.add(host);
                }
              }

              // Fast-fail in server-only mode or on definitive/invalid errors
              if (
                downloadMode === 'server' ||
                nonRetryableCodes.has(errorCode) ||
                definitiveStatuses.has(httpStatus)
              ) {
                throw new Error(`[${errorCode}] ${serverErrorMsg || `HTTP ${serverRes.status}`}`);
              }
            }
          }

          // Direct browser CORS fetch (in 'browser' mode, circuit-breaker bypass, or 'auto' fallback)
          if (!response) {
            try {
              const directResponse = await fetch(url, { signal: controller.signal });
              if (!directResponse.ok) {
                throw new Error(serverErrorMsg || `HTTP ${directResponse.status}: ${directResponse.statusText}`);
              }
              response = directResponse;
            } catch (directErr: any) {
              if (directErr?.name === 'AbortError') throw directErr;
              const fallbackHint =
                downloadMode === 'browser'
                  ? 'CORS blocked in Browser mode — switch to Auto or Server mode (Stealth ON)'
                  : serverErrorMsg || directErr?.message || 'CORS or Network Error';
              throw new Error(fallbackHint);
            }
          }

          const blob = await response.blob();
          if (isCancelledRef.current) break;

          const contentType = response.headers.get('content-type') || '';
          const validPdf = await verifyBlobIsPdf(blob, contentType);
          if (!validPdf) {
            throw new Error(blob.size === 0 ? '[EMPTY_BODY] Empty response' : '[NOT_A_PDF] Response is not a valid PDF');
          }

          const fileName = extractFilenameFromResponse(response, url, idx);
          const tempFile = new File([blob], fileName, { type: 'application/pdf' });
          (tempFile as any).sourceUrl = url;

          // Persist Blob directly to IndexedDB and keep ONLY lightweight metadata in React RAM
          const meta = await putSingleFileToDB(tempFile, baseOrder + idx);
          fetchedMetaSlots[idx] = meta;

          onFilesAdded([meta]);
        } catch (err: any) {
          if (err?.name !== 'AbortError' && !isCancelledRef.current) {
            console.warn('Failed to fetch PDF from URL:', url, err?.message || err);
            errorsSlots[idx] = `${url.slice(0, 38)}... (${err?.message || 'CORS or Network Error'})`;
          }
        } finally {
          inFlightUrlsRef.current.delete(url);
          activeAbortControllersRef.current.delete(controller);
          if (!isCancelledRef.current) {
            completedCount++;
            const endPct = Math.round((completedCount / rawUrls.length) * 100);
            setLoadProgress({
              active: true,
              title: `Downloaded ${completedCount} of ${rawUrls.length} PDF(s) (${urlConcurrency}x parallel)`,
              current: completedCount,
              total: rawUrls.length,
              percent: endPct,
            });
          }
        }
      }
    }

    await Promise.all(Array.from({ length: urlConcurrency }, () => fetchWorker()));

    // Clean up any URLs left marked in-flight if cancelled early
    for (const url of rawUrls) {
      inFlightUrlsRef.current.delete(url);
    }

    const fetchedMetas = fetchedMetaSlots.filter((m): m is QueuedFileMeta => m !== null);
    const errors = errorsSlots.filter((e): e is string => e !== null);
    const dedupNote = skippedDuplicates > 0 ? ` (${skippedDuplicates} duplicate(s) skipped)` : '';

    setIsFetchingUrl(false);
    setTimeout(() => {
      setLoadProgress((prev) => ({ ...prev, active: false }));
    }, 500);

    if (fetchedMetas.length > 0) {
      setUrlInput('');
      if (autoExtract && onFilesAddedAndExtractDirectly) {
        onFilesAddedAndExtractDirectly(fetchedMetas);
      }
      if (errors.length === 0) {
        setUrlStatus({
          type: 'success',
          message: autoExtract
            ? `Loaded ${fetchedMetas.length} PDF(s)${dedupNote} and started extraction!`
            : `Successfully loaded ${fetchedMetas.length} PDF(s)${dedupNote} to queue!`,
        });
      } else {
        setUrlStatus({
          type: 'error',
          message: `Loaded ${fetchedMetas.length} PDF(s)${dedupNote}. Failed: ${errors.join(', ')}`,
        });
      }
    } else if (!isCancelledRef.current) {
      setUrlStatus({
        type: 'error',
        message: `Failed to fetch PDF(s)${dedupNote}. Details: ${errors.join(', ')}`,
      });
    } else {
      setUrlStatus({
        type: 'error',
        message: 'Download operation was cancelled by user.',
      });
    }
  };

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  };

  const queueStartIdx = (queuePage - 1) * queuePageSize;
  const paginatedQueueFiles = files.slice(queueStartIdx, queueStartIdx + queuePageSize);

  return (
    <div className="w-full space-y-3">
      {/* Upload Source Switcher Tabs */}
      <div className="flex items-center gap-1 p-1 bg-slate-200/80 dark:bg-slate-800 rounded-xl w-fit text-xs font-bold text-slate-700 dark:text-slate-300">
        <button
          type="button"
          onClick={() => setUploadSource('local')}
          className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg transition-all cursor-pointer ${
            uploadSource === 'local'
              ? 'bg-white dark:bg-slate-700 text-blue-700 dark:text-blue-300 shadow-2xs font-extrabold'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <Upload className="w-3.5 h-3.5" />
          <span>Upload Files</span>
        </button>

        <button
          type="button"
          onClick={() => setUploadSource('url')}
          className={`flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg transition-all cursor-pointer ${
            uploadSource === 'url'
              ? 'bg-white dark:bg-slate-700 text-blue-700 dark:text-blue-300 shadow-2xs font-extrabold'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <LinkIcon className="w-3.5 h-3.5" />
          <span>PDF URLs</span>
        </button>
      </div>

      {/* Loading & Download Progress Bar with Pause / Resume / Cancel */}
      {loadProgress.active && (
        <div className="p-3.5 bg-blue-50/95 border border-blue-200 rounded-2xl space-y-2.5 shadow-2xs animate-in fade-in duration-200">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-blue-900">
            <div className="flex items-center gap-2">
              {isPaused ? (
                <Pause className="w-3.5 h-3.5 text-amber-600" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5 text-blue-600 animate-spin" />
              )}
              <span>{isPaused ? `[Paused] ${loadProgress.title}` : loadProgress.title}</span>
            </div>
            <span className="font-mono text-blue-700">{loadProgress.percent}%</span>
          </div>

          <div className="w-full bg-blue-200/70 h-2.5 rounded-full overflow-hidden shadow-inner">
            <div
              className={`h-full rounded-full transition-all duration-300 ease-out ${
                isPaused ? 'bg-amber-500' : 'bg-blue-600'
              }`}
              style={{ width: `${loadProgress.percent}%` }}
            />
          </div>

          {/* Action buttons: Pause, Resume, Cancel */}
          <div className="flex items-center justify-end gap-2 pt-0.5">
            {isPaused ? (
              <button
                type="button"
                onClick={handleResume}
                className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold flex items-center gap-1 cursor-pointer transition-colors shadow-2xs"
              >
                <Play className="w-3 h-3" />
                <span>Resume</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handlePause}
                className="px-2.5 py-1 bg-amber-500 hover:bg-amber-600 text-white rounded-lg text-xs font-bold flex items-center gap-1 cursor-pointer transition-colors shadow-2xs"
              >
                <Pause className="w-3 h-3" />
                <span>Pause</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleCancel}
              className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold flex items-center gap-1 cursor-pointer transition-colors shadow-2xs"
            >
              <XCircle className="w-3 h-3" />
              <span>Cancel</span>
            </button>
          </div>
        </div>
      )}

      {/* Main Upload Box */}
      {uploadSource === 'local' ? (
        <div
          id="dropZone"
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onClick={() => !disabled && fileInputRef.current?.click()}
          className={`group relative border-2 border-dashed rounded-2xl p-6 md:p-8 text-center cursor-pointer transition-all duration-200 ${
            disabled ? 'opacity-60 cursor-not-allowed bg-slate-50 dark:bg-slate-900 border-slate-300 dark:border-slate-800' : ''
          } ${
            isDragOver
              ? 'border-blue-500 bg-blue-50/80 dark:bg-blue-950/40 scale-[1.005] shadow-md'
              : 'border-slate-300 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900/40 hover:bg-slate-100/80 dark:hover:bg-slate-800/60 hover:border-blue-400 dark:hover:border-blue-500'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            id="pdfFiles"
            multiple
            accept=".pdf,application/pdf"
            className="hidden"
            onChange={handleFileChange}
            disabled={disabled}
          />

          <div className="flex flex-col items-center justify-center space-y-2">
            <div className="w-12 h-12 rounded-2xl bg-blue-100 dark:bg-blue-900/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shadow-sm group-hover:scale-110 transition-transform">
              <Upload className="w-6 h-6" />
            </div>
            <div>
              <span className="text-base font-bold text-slate-800 dark:text-slate-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors">
                Drop PDF files here or click to browse
              </span>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Supports batch uploads (multi-page invoices, manifests, forms)</p>
            </div>

            {files.length > 0 && (
              <div
                id="fileCountText"
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-800 dark:text-blue-300 font-bold text-xs mt-2"
              >
                <FileText className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                {files.length} file(s) selected
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="p-5 bg-slate-50/90 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 rounded-2xl space-y-3">
          <div className="space-y-1">
            <label className="block text-xs font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
              <LinkIcon className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <span>Enter Direct PDF URLs:</span>
            </label>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Paste one or multiple public direct links to PDF files (separated by line or comma):
            </p>
          </div>

          <textarea
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            disabled={disabled || isFetchingUrl}
            placeholder="https://example.com/document1.pdf&#10;https://example.com/invoice_2024.pdf"
            rows={3}
            className="w-full px-3.5 py-2.5 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-xl text-xs font-mono text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all shadow-2xs"
          />

          {/* Hybrid download mode, Stealth Mode & configurable concurrency */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">Mode:</span>
              <div className="flex items-center gap-1 p-0.5 bg-slate-200/80 dark:bg-slate-800 rounded-lg">
                {(
                  [
                    { id: 'auto', label: 'Auto' },
                    { id: 'server', label: 'Server' },
                    { id: 'browser', label: 'Browser' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    disabled={disabled || isFetchingUrl}
                    onClick={() => setDownloadMode(m.id)}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                      downloadMode === m.id
                        ? 'bg-white dark:bg-slate-700 text-blue-700 dark:text-blue-300 shadow-2xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              {downloadMode !== 'browser' && (
                <button
                  type="button"
                  disabled={disabled || isFetchingUrl}
                  onClick={() => setStealthMode((v) => !v)}
                  title="Uses got-scraping desktop Chrome/Edge headers with HTTP/2 → HTTP/1.1 auto-downgrade"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-bold transition-all cursor-pointer disabled:opacity-50 ${
                    stealthMode
                      ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300'
                      : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-500 dark:text-slate-400'
                  }`}
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Stealth {stealthMode ? 'ON' : 'OFF'}</span>
                </button>
              )}
            </div>

            <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-600 dark:text-slate-400">
              <span>Concurrency (1–200):</span>
              <input
                type="number"
                min={1}
                max={200}
                value={downloadConcurrency}
                disabled={disabled || isFetchingUrl}
                onChange={(e) => {
                  const val = parseInt(e.target.value, 10);
                  setDownloadConcurrency(isNaN(val) ? 6 : Math.max(1, Math.min(200, val)));
                }}
                aria-label="Download concurrency limit"
                className="w-16 px-2 py-1 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg text-xs text-center font-mono font-bold text-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </label>
          </div>

          {downloadMode === 'browser' && (
            <div className="px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 text-[11px] text-amber-800 dark:text-amber-200 flex items-center gap-2">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>
                <b>Browser mode</b> only works for hosts that allow CORS. For corporate hosts like <b>source.z2data.com</b>, switch to <b>Auto</b> or <b>Server</b> mode with <b>Stealth ON</b>.
              </span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2.5 pt-1">
            <div className="flex flex-wrap items-center gap-2">
              {/* Button 1: Add to Queue */}
              <button
                type="button"
                onClick={() => handleFetchUrls(false)}
                disabled={disabled || isFetchingUrl || !urlInput.trim()}
                className="px-3.5 py-2 bg-slate-800 hover:bg-slate-900 text-white rounded-xl font-bold text-xs transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isFetchingUrl ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    Fetching...
                  </>
                ) : (
                  <>
                    <Download className="w-3.5 h-3.5 text-slate-300" />
                    Fetch & Add to Queue
                  </>
                )}
              </button>

              {/* Button 2: Fetch & Extract Directly */}
              <button
                type="button"
                onClick={() => handleFetchUrls(true)}
                disabled={disabled || isFetchingUrl || !urlInput.trim()}
                className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-bold text-xs transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isFetchingUrl ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    Processing...
                  </>
                ) : (
                  <>
                    <Download className="w-3.5 h-3.5" />
                    ⚡ Fetch & Extract Directly
                  </>
                )}
              </button>
            </div>

            {files.length > 0 && (
              <span className="text-xs text-blue-700 dark:text-blue-300 font-bold bg-blue-50 dark:bg-blue-950 px-2.5 py-1 rounded-lg border border-blue-200 dark:border-blue-800">
                Queue: {files.length} file(s)
              </span>
            )}
          </div>

          {urlStatus && (
            <div
              className={`p-2.5 rounded-xl text-xs font-medium flex items-center gap-2 border ${
                urlStatus.type === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-950/80 text-emerald-800 dark:text-emerald-200 border-emerald-200 dark:border-emerald-800'
                  : 'bg-amber-50 dark:bg-amber-950/80 text-amber-900 dark:text-amber-200 border-amber-200 dark:border-amber-800'
              }`}
            >
              {urlStatus.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              )}
              <span>{urlStatus.message}</span>
            </div>
          )}
        </div>
      )}

      {/* Queued Files Collapsible & Paginated Section */}
      {files.length > 0 && (
        <div className="bg-slate-50/90 dark:bg-slate-900/90 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden shadow-2xs">
          {/* Header & Toggle */}
          <div className="flex items-center justify-between p-3 bg-slate-100/80 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-800 text-xs font-bold text-slate-700 dark:text-slate-200">
            <button
              type="button"
              onClick={() => setIsQueueExpanded(!isQueueExpanded)}
              className="flex items-center gap-2 hover:text-blue-600 dark:hover:text-blue-400 transition-colors cursor-pointer text-left focus:outline-none"
            >
              {isQueueExpanded ? (
                <ChevronUp className="w-4 h-4 text-slate-500 dark:text-slate-400" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-500 dark:text-slate-400" />
              )}
              <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <span>Queued Files ({files.length})</span>
              <span className="text-[10px] font-normal text-slate-500 dark:text-slate-400 bg-slate-200 dark:bg-slate-700 px-2 py-0.5 rounded-full">
                {isQueueExpanded ? 'Click to hide' : 'Click to expand'}
              </span>
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClearAll();
              }}
              className="text-red-500 dark:text-red-400 hover:text-red-700 dark:hover:text-red-300 flex items-center gap-1 transition-colors px-2 py-1 rounded-md hover:bg-red-50 dark:hover:bg-red-950/50 font-semibold cursor-pointer"
              disabled={disabled}
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear All
            </button>
          </div>

          {/* Collapsible Paginated List */}
          {isQueueExpanded && (
            <>
              <div className="max-h-56 overflow-y-auto p-2 space-y-1.5 text-xs">
                {paginatedQueueFiles.map((file, idx) => (
                  <div
                    key={file.id}
                    className="flex items-center justify-between p-2 rounded-lg bg-white dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700/80 hover:border-slate-300 dark:hover:border-slate-600 transition-colors group"
                  >
                    <div className="flex items-center space-x-2 truncate pr-2">
                      <span className="text-[10px] font-mono text-slate-400 dark:text-slate-500 w-6 text-right shrink-0">
                        {queueStartIdx + idx + 1}.
                      </span>
                      <FileText className="w-4 h-4 text-blue-500 dark:text-blue-400 shrink-0" />
                      <span className="font-medium text-slate-800 dark:text-slate-100 truncate" title={file.name}>
                        {file.name}
                      </span>
                      <span className="text-slate-400 dark:text-slate-400 text-[11px] shrink-0">
                        ({formatFileSize(file.size)})
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onFileRemoved(file.id);
                      }}
                      className="text-slate-400 dark:text-slate-400 hover:text-red-500 dark:hover:text-red-400 transition-colors p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
                      title="Remove file"
                      disabled={disabled}
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>

              {files.length > 25 && (
                <div className="px-3 py-2 bg-slate-100/70 dark:bg-slate-800/60 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                  <div className="flex items-center gap-2">
                    <span>
                      Showing <b>{queueStartIdx + 1}</b>–<b>{Math.min(queueStartIdx + queuePageSize, files.length)}</b> of{' '}
                      <b>{files.length}</b>
                    </span>
                    <div className="flex items-center gap-1">
                      {[25, 50].map((size) => (
                        <button
                          key={size}
                          type="button"
                          onClick={() => {
                            setQueuePageSize(size);
                            setQueuePage(1);
                          }}
                          className={`px-1.5 py-0.5 rounded font-bold cursor-pointer ${
                            queuePageSize === size
                              ? 'bg-blue-600 text-white'
                              : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          {size}
                        </button>
                      ))}
                    </div>
                  </div>

                  {totalQueuePages > 1 && (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={queuePage <= 1}
                        onClick={() => setQueuePage((p) => Math.max(1, p - 1))}
                        className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer flex items-center gap-0.5"
                      >
                        <ChevronLeft className="w-3 h-3" />
                        Prev
                      </button>
                      <span className="px-1.5 font-mono font-bold">
                        {queuePage}/{totalQueuePages}
                      </span>
                      <button
                        type="button"
                        disabled={queuePage >= totalQueuePages}
                        onClick={() => setQueuePage((p) => Math.min(totalQueuePages, p + 1))}
                        className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 disabled:opacity-40 cursor-pointer flex items-center gap-0.5"
                      >
                        Next
                        <ChevronRight className="w-3 h-3" />
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
