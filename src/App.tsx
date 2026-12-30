import React, { useState, useEffect, useRef } from 'react';
import {
  ExtractMode,
  ScanMode,
  ExtractedRow,
  KeywordMatchTarget,
  KeywordLineSeparator,
  QueuedFileMeta,
} from './types';
import { DropZone } from './components/DropZone';
import { ExtractionSettings } from './components/ExtractionSettings';
import { ResultsTable } from './components/ResultsTable';
import {
  extractFastLines,
  extractTablesFromPDF,
  extractLinksFromPDF,
  parseLineNumbers,
  findAllKeywordMatches,
  exportToXLSX,
  createPdfWorker,
} from './utils/pdfExtractor';
import { UserGuideModal } from './components/UserGuideModal';
import { UpdateBanner } from './components/UpdateBanner';
import {
  loadFileMetasFromDB,
  loadSingleFileFromDB,
  putSingleFileToDB,
  removeFileFromDB,
  clearFilesFromDB,
  saveExtractedDataToDB,
  loadExtractedDataFromDB,
  clearExtractedDataFromDB,
} from './utils/storage';
import {
  FileSpreadsheet,
  XCircle,
  RefreshCw,
  CheckCircle,
  AlertCircle,
  FileText,
  Zap,
  Activity,
  Award,
  Layers,
  Trash2,
  Download,
  Sun,
  Moon,
  Pause,
  Play,
} from 'lucide-react';

export default function App() {
  const [queuedFiles, setQueuedFiles] = useState<QueuedFileMeta[]>([]);
  const [extractMode, setExtractMode] = useState<ExtractMode>('line_numbers');
  const [targetInput, setTargetInput] = useState<string>('');
  const [targetKeywordsInput, setTargetKeywordsInput] = useState<string>('');
  const [keywordTarget, setKeywordTarget] = useState<KeywordMatchTarget>('smart');
  const [keywordLineOffset, setKeywordLineOffset] = useState<number>(1);
  const [keywordLineCount, setKeywordLineCount] = useState<number>(1);
  const [keywordLineSeparator, setKeywordLineSeparator] = useState<KeywordLineSeparator>('newline');
  const [includeKeywordLine, setIncludeKeywordLine] = useState<boolean>(false);
  const [scanMode, setScanMode] = useState<ScanMode>('all_pages');

  // Theme State (light | dark) - Default to 'dark'
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('pdf_theme');
      if (saved === 'light') return 'light';
      return 'dark';
    } catch {
      return 'dark';
    }
  });

  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isExtractPaused, setIsExtractPaused] = useState<boolean>(false);
  const [hideResultsDuringRun, setHideResultsDuringRun] = useState<boolean>(false);
  const [progressPercent, setProgressPercent] = useState<number>(0);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [processingTimeSec, setProcessingTimeSec] = useState<string>('');

  const [extractedData, setExtractedData] = useState<ExtractedRow[]>([]);
  const [hasReport, setHasReport] = useState<boolean>(false);
  const [isUserGuideOpen, setIsUserGuideOpen] = useState<boolean>(false);
  const [desktopVersion, setDesktopVersion] = useState<string>('');
  const [isCheckingUpdates, setIsCheckingUpdates] = useState<boolean>(false);

  const isAbortedRef = useRef<boolean>(false);
  const isExtractPausedRef = useRef<boolean>(false);
  const savePrefsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.desktopAPI : undefined;
    if (api?.isDesktop) {
      api.getAppVersion?.().then((v) => {
        if (v) setDesktopVersion(v);
      }).catch(() => {});
    }
  }, []);

  // Sync Theme with DOM & LocalStorage
  useEffect(() => {
    try {
      const root = document.documentElement;
      const body = document.body;
      if (theme === 'dark') {
        root.classList.add('dark');
        body.classList.add('dark');
      } else {
        root.classList.remove('dark');
        body.classList.remove('dark');
      }
      localStorage.setItem('pdf_theme', theme);
    } catch (e) {
      console.warn('Failed to update theme in DOM/localStorage:', e);
    }
  }, [theme]);

  // Load preferences and restore persisted files & extracted data on mount
  useEffect(() => {
    try {
      const mode = localStorage.getItem('pdf_extract_mode') as ExtractMode | null;
      const input = localStorage.getItem('pdf_target_input');
      const kwInput = localStorage.getItem('pdf_target_keywords');
      const kwTarget = localStorage.getItem('pdf_keyword_target') as KeywordMatchTarget | null;
      const kwOffset = localStorage.getItem('pdf_keyword_offset');
      const kwCount = localStorage.getItem('pdf_keyword_count');
      const kwSep = localStorage.getItem('pdf_keyword_sep') as KeywordLineSeparator | null;
      const kwIncludeLine = localStorage.getItem('pdf_keyword_include_line');
      const scan = localStorage.getItem('pdf_scan_mode') as ScanMode | null;

      if (mode) setExtractMode(mode);
      if (input !== null) setTargetInput(input);
      if (kwInput !== null) setTargetKeywordsInput(kwInput);
      if (
        kwTarget === 'smart' ||
        kwTarget === 'next_line' ||
        kwTarget === 'prev_line' ||
        kwTarget === 'same_line'
      ) {
        setKeywordTarget(kwTarget);
      }
      if (kwOffset !== null) {
        const parsedOffset = parseInt(kwOffset, 10);
        if (!isNaN(parsedOffset) && parsedOffset >= 1) {
          setKeywordLineOffset(parsedOffset);
        }
      }
      if (kwCount !== null) {
        const parsedCount = parseInt(kwCount, 10);
        if (!isNaN(parsedCount) && parsedCount >= 1) {
          setKeywordLineCount(parsedCount);
        }
      }
      if (kwSep === 'newline' || kwSep === 'space' || kwSep === 'pipe') {
        setKeywordLineSeparator(kwSep);
      }
      if (kwIncludeLine === 'true' || kwIncludeLine === 'false') {
        setIncludeKeywordLine(kwIncludeLine === 'true');
      }
      if (scan) setScanMode(scan);
    } catch (e) {
      console.warn('LocalStorage unavailable:', e);
    }

    // Restore lightweight file metadata from IndexedDB (0 Blobs loaded into RAM)
    loadFileMetasFromDB().then((savedMetas) => {
      if (savedMetas && savedMetas.length > 0) {
        setQueuedFiles(savedMetas);
      }
    });

    // Restore saved extracted results across refreshes
    loadExtractedDataFromDB().then((savedResult) => {
      if (savedResult && savedResult.data && savedResult.data.length > 0) {
        setExtractedData(savedResult.data);
        setHasReport(true);
        if (savedResult.processingTimeSec) {
          setProcessingTimeSec(savedResult.processingTimeSec);
          setStatusMessage(`Restored previous session (${savedResult.data.length} records preserved)`);
        }
      }
    });
  }, []);

  // Debounced persistence to localStorage so typing/toggling stays fast
  const writePreferencesNow = (
    mode: ExtractMode,
    input: string,
    scan: ScanMode,
    kwInput?: string,
    kwTarget?: KeywordMatchTarget,
    kwOffset?: number,
    kwCount?: number,
    kwSep?: KeywordLineSeparator,
    kwIncludeLine?: boolean
  ) => {
    try {
      localStorage.setItem('pdf_extract_mode', mode);
      localStorage.setItem('pdf_target_input', input);
      if (kwInput !== undefined) {
        localStorage.setItem('pdf_target_keywords', kwInput);
      }
      if (kwTarget !== undefined) {
        localStorage.setItem('pdf_keyword_target', kwTarget);
      }
      if (kwOffset !== undefined) {
        localStorage.setItem('pdf_keyword_offset', String(kwOffset));
      }
      if (kwCount !== undefined) {
        localStorage.setItem('pdf_keyword_count', String(kwCount));
      }
      if (kwSep !== undefined) {
        localStorage.setItem('pdf_keyword_sep', kwSep);
      }
      if (kwIncludeLine !== undefined) {
        localStorage.setItem('pdf_keyword_include_line', String(kwIncludeLine));
      }
      localStorage.setItem('pdf_scan_mode', scan);
    } catch (e) {
      console.warn('Failed to save preferences:', e);
    }
  };

  const savePreferences = (
    mode: ExtractMode,
    input: string,
    scan: ScanMode,
    kwInput?: string,
    kwTarget?: KeywordMatchTarget,
    kwOffset?: number,
    kwCount?: number,
    kwSep?: KeywordLineSeparator,
    kwIncludeLine?: boolean,
    immediate = false
  ) => {
    if (savePrefsTimerRef.current) {
      clearTimeout(savePrefsTimerRef.current);
      savePrefsTimerRef.current = null;
    }
    if (immediate) {
      writePreferencesNow(mode, input, scan, kwInput, kwTarget, kwOffset, kwCount, kwSep, kwIncludeLine);
      return;
    }
    savePrefsTimerRef.current = setTimeout(() => {
      writePreferencesNow(mode, input, scan, kwInput, kwTarget, kwOffset, kwCount, kwSep, kwIncludeLine);
      savePrefsTimerRef.current = null;
    }, 250);
  };

  useEffect(() => {
    return () => {
      if (savePrefsTimerRef.current) {
        clearTimeout(savePrefsTimerRef.current);
      }
    };
  }, []);

  const handleFilesAdded = (newMetas: QueuedFileMeta[]) => {
    setQueuedFiles((prev) => {
      const existingIds = new Set(prev.map((m) => m.id));
      const uniqueNew = newMetas.filter((m) => !existingIds.has(m.id));
      if (uniqueNew.length === 0) return prev;
      return [...prev, ...uniqueNew];
    });
  };

  const handleFileRemoved = (fileId: string) => {
    setQueuedFiles((prev) => prev.filter((m) => m.id !== fileId));
    removeFileFromDB(fileId);
  };

  const handleClearAll = () => {
    setQueuedFiles([]);
    clearFilesFromDB();
  };

  const handleClearExtractedData = () => {
    setExtractedData([]);
    setHasReport(false);
    setProcessingTimeSec('');
    setStatusMessage('');
    clearExtractedDataFromDB();
  };

  const checkExtractPauseOrCancel = async (): Promise<boolean> => {
    while (isExtractPausedRef.current && !isAbortedRef.current) {
      await new Promise((r) => setTimeout(r, 150));
    }
    return isAbortedRef.current;
  };

  const pauseProcessing = () => {
    isExtractPausedRef.current = true;
    setIsExtractPaused(true);
    setStatusMessage('Extraction paused by user.');
  };

  const resumeProcessing = () => {
    isExtractPausedRef.current = false;
    setIsExtractPaused(false);
    setStatusMessage('Resuming extraction...');
  };

  const abortProcessing = () => {
    isAbortedRef.current = true;
    isExtractPausedRef.current = false;
    setIsExtractPaused(false);
    setStatusMessage('Operation cancelled by user.');
    setIsProcessing(false);
  };

  const processPDFs = async (overrideMetas?: QueuedFileMeta[]) => {
    const metasToUse =
      Array.isArray(overrideMetas) && overrideMetas.length > 0 ? overrideMetas : queuedFiles;
    if (!metasToUse || metasToUse.length === 0) {
      alert('Please select at least one PDF file.');
      return;
    }

    const rawInput = targetInput.trim();
    if (!rawInput && extractMode !== 'combined' && extractMode !== 'tables' && extractMode !== 'links') {
      alert('Please specify lines or keywords to extract.');
      return;
    }

    savePreferences(
      extractMode,
      rawInput,
      scanMode,
      targetKeywordsInput,
      keywordTarget,
      keywordLineOffset,
      keywordLineCount,
      keywordLineSeparator,
      includeKeywordLine,
      true
    );
    isAbortedRef.current = false;
    isExtractPausedRef.current = false;
    setIsExtractPaused(false);
    setIsProcessing(true);
    setProgressPercent(0);
    setStatusMessage('Starting memory-optimized extraction engine...');
    setProcessingTimeSec('');

    const targetLines = (extractMode === 'line_numbers' || extractMode === 'combined') ? parseLineNumbers(rawInput) : [];
    const keywords =
      extractMode === 'keywords'
        ? rawInput.split(',').map((k) => k.trim()).filter(Boolean)
        : extractMode === 'combined'
        ? targetKeywordsInput.split(',').map((k) => k.trim()).filter(Boolean)
        : [];
    const linkFilters =
      extractMode === 'links'
        ? rawInput.split(',').map((f) => f.trim()).filter(Boolean)
        : [];

    const totalFiles = metasToUse.length;
    const resultsByFile: ExtractedRow[][] = new Array(totalFiles).fill(null).map(() => []);
    let completedCount = 0;
    const startTime = performance.now();

    // Reusable PDFWorker pool + disableFontFace lets us run up to 8 parallel workers with low RAM & zero worker respawn overhead
    const CONCURRENCY_LIMIT = Math.min(8, Math.max(3, navigator.hardwareConcurrency || 4));
    const workerCount = Math.min(CONCURRENCY_LIMIT, totalFiles);
    let lastProgressPaint = 0;

    async function processSingleFile(
      meta: QueuedFileMeta,
      targetRows: ExtractedRow[],
      sharedWorker?: ReturnType<typeof createPdfWorker>
    ) {
      if (await checkExtractPauseOrCancel()) return;
      let file: File | null = null;
      try {
        // Fetch ONLY this single Blob from IndexedDB right when needed
        file = await loadSingleFileFromDB(meta);

        // Fallback: if Blob was evicted from storage and sourceUrl exists, fetch on-demand
        if (!file && meta.sourceUrl) {
          const resp = await fetch(`/api/fetch-pdf?url=${encodeURIComponent(meta.sourceUrl)}`);
          if (resp.ok) {
            const blob = await resp.blob();
            file = new File([blob], meta.name, { type: 'application/pdf' });
            (file as any).sourceUrl = meta.sourceUrl;
            await putSingleFileToDB(file);
          }
        }

        if (!file) {
          throw new Error('File Blob not found in local IndexedDB storage');
        }

        const fileSourceUrl = meta.sourceUrl || (file as any).sourceUrl || (file as any).url || '';

        if (extractMode === 'links') {
          const linkRows = await extractLinksFromPDF(file, scanMode, sharedWorker, linkFilters);
          if (linkRows.length > 0) {
            targetRows.push(...linkRows);
          } else {
            targetRows.push({
              'File Name': meta.name,
              'File URL / Link': fileSourceUrl || '-',
              'Page': '-',
              'Link #': 0,
              'Link Text': '[No matching links found]',
              'Extracted URL': '-',
              'Link Type': '-',
            });
          }
        } else if (extractMode === 'tables') {
          const tableRows = await extractTablesFromPDF(file, scanMode, sharedWorker);
          if (tableRows.length > 0) {
            targetRows.push(...tableRows);
          } else {
            targetRows.push({
              'File Name': meta.name,
              'File URL / Link': fileSourceUrl || '-',
              'Status': 'No structured tables detected',
            });
          }
        } else {
          const { lines, links } = await extractFastLines(file, scanMode, sharedWorker);
          const linkString = fileSourceUrl || (links.length > 0 ? links.join(' | ') : '-');

          if (extractMode === 'line_numbers') {
            const rowResult: ExtractedRow = {
              'File Name': meta.name,
              'File URL / Link': linkString,
            };
            targetLines.forEach((lineNum) => {
              rowResult[`Line ${lineNum}`] =
                lines[lineNum - 1] !== undefined ? lines[lineNum - 1] : '[Not Found]';
            });
            rowResult['Total Lines'] = lines.length;
            targetRows.push(rowResult);
          } else if (extractMode === 'keywords') {
            keywords.forEach((kw) => {
              const matches = findAllKeywordMatches(
                lines,
                kw,
                keywordTarget,
                keywordLineOffset,
                keywordLineCount,
                keywordLineSeparator,
                includeKeywordLine
              );
              if (matches.length > 0) {
                matches.forEach((matchValue, occurrenceIdx) => {
                  targetRows.push({
                    'File Name': meta.name,
                    'File URL / Link': linkString,
                    'Keyword': kw,
                    'Occurrence': occurrenceIdx + 1,
                    'Extracted Value': matchValue,
                    'Total Lines': lines.length,
                  });
                });
              } else {
                targetRows.push({
                  'File Name': meta.name,
                  'File URL / Link': linkString,
                  'Keyword': kw,
                  'Occurrence': 0,
                  'Extracted Value': '[Not Found]',
                  'Total Lines': lines.length,
                });
              }
            });
          } else if (extractMode === 'combined') {
            // Combined Mode: Unified Row per File containing Line Numbers + Keywords!
            const rowResult: ExtractedRow = {
              'File Name': meta.name,
              'File URL / Link': linkString,
            };

            // 1. Line numbers extraction
            targetLines.forEach((lineNum) => {
              rowResult[`Line ${lineNum}`] =
                lines[lineNum - 1] !== undefined ? lines[lineNum - 1] : '[Not Found]';
            });

            // 2. Keywords extraction
            keywords.forEach((kw) => {
              const matches = findAllKeywordMatches(
                lines,
                kw,
                keywordTarget,
                keywordLineOffset,
                keywordLineCount,
                keywordLineSeparator,
                includeKeywordLine
              );
              rowResult[`KW: ${kw}`] = matches.length > 0 ? matches.join(' | ') : '[Not Found]';
            });

            rowResult['Total Lines'] = lines.length;
            targetRows.push(rowResult);
          }
        }
      } catch (err: any) {
        const errDetail = err?.message || String(err);
        console.error('File Read Error:', meta.name, err);
        targetRows.push({
          'File Name': meta.name,
          'File URL / Link': meta.sourceUrl || '-',
          'Error': `[File Read Error: ${errDetail}]`,
        });
      } finally {
        // Release File/Blob reference immediately so GC can reclaim RAM
        file = null;
        completedCount++;
        const now = performance.now();
        if (completedCount === totalFiles || now - lastProgressPaint >= 80) {
          lastProgressPaint = now;
          const percent = Math.round((completedCount / totalFiles) * 100);
          setProgressPercent(percent);
          setStatusMessage(`Processing (${workerCount}x parallel): ${completedCount}/${totalFiles} files (${percent}%)`);
        }
      }
    }

    let nextFileIndex = 0;
    async function workerLoop() {
      const sharedWorker = createPdfWorker();
      try {
        while (true) {
          if (await checkExtractPauseOrCancel()) break;
          const idx = nextFileIndex++;
          if (idx >= totalFiles) break;
          await processSingleFile(metasToUse[idx], resultsByFile[idx], sharedWorker);
          // Yield to event loop after every file so progress UI, Pause, and Cancel remain responsive
          await new Promise((r) => setTimeout(r, 0));
          if (await checkExtractPauseOrCancel()) break;
        }
      } finally {
        try {
          sharedWorker?.destroy();
        } catch {
          // ignore worker destroy errors
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));

    if (!isAbortedRef.current) {
      const results = resultsByFile.flat();
      const timeInSeconds = ((performance.now() - startTime) / 1000).toFixed(2);
      setProgressPercent(100);
      setProcessingTimeSec(timeInSeconds);
      setStatusMessage(`Completed in ${timeInSeconds}s! Downloading Excel report...`);
      setExtractedData(results);
      setHasReport(true);
      exportToXLSX(results, 'PDF_Report');
      await saveExtractedDataToDB(results, timeInSeconds);
    }

    isExtractPausedRef.current = false;
    setIsExtractPaused(false);
    setIsProcessing(false);
  };

  const handleRedownload = () => {
    if (extractedData.length > 0) {
      exportToXLSX(extractedData, 'PDF_Report');
    } else {
      alert('No extracted data available to download.');
    }
  };

  const workerThreads = Math.min(8, Math.max(3, navigator.hardwareConcurrency || 4));

  return (
    <div className="min-h-screen bg-slate-100 dark:bg-slate-950 text-slate-800 dark:text-slate-100 flex flex-col font-sans selection:bg-blue-200 dark:selection:bg-blue-800 transition-colors duration-200">
      <UpdateBanner />
      {/* Application Header */}
      <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 sticky top-0 z-30 shadow-xs">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 bg-blue-600 rounded-xl flex items-center justify-center text-white shadow-md shadow-blue-500/20">
              <Zap className="w-5 h-5 fill-white/20" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-slate-900 dark:text-slate-100 tracking-tight flex items-center gap-2">
                Pro PDF Data Extractor{' '}
                <span className="text-blue-600 dark:text-blue-400 text-xs font-extrabold px-1.5 py-0.5 bg-blue-50 dark:bg-blue-950/80 rounded-md border border-blue-200 dark:border-blue-800">
                  v{desktopVersion || '2.5'}
                </span>
              </h1>
              <p className="developer-credit text-[11px] text-slate-500 dark:text-slate-400 font-semibold tracking-wider uppercase">
                Developed by ENG Ahmed Bahgat
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 sm:gap-6">
            <div className="hidden sm:block text-right">
              <p className="text-[10px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-bold">System Status</p>
              <p className="text-xs text-emerald-600 dark:text-emerald-400 font-semibold flex items-center justify-end gap-1">
                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                Engine: Ready
              </p>
            </div>

            <div className="hidden sm:block w-px h-8 bg-slate-200 dark:bg-slate-800"></div>

            <div className="hidden sm:flex items-center gap-2">
              <span className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/80 border border-blue-200 dark:border-blue-800 rounded-lg">
                <Award className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                Pro Edition
              </span>
            </div>

            {/* User Guide Modal Trigger Button */}
            <button
              type="button"
              onClick={() => setIsUserGuideOpen(true)}
              className="px-3 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white transition-colors flex items-center gap-1.5 text-xs font-bold cursor-pointer shadow-sm shadow-blue-500/20"
              title="عرض دليل الاستخدام (User Guide)"
            >
              <FileText className="w-4 h-4" />
              <span className="hidden md:inline">دليل الاستخدام</span>
            </button>

            {/* Theme Toggle Button */}
            <button
              type="button"
              onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
              className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700/80 transition-colors flex items-center gap-1.5 text-xs font-bold cursor-pointer shadow-2xs"
              title={theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode'}
            >
              {theme === 'light' ? (
                <>
                  <Moon className="w-4 h-4 text-slate-700" />
                  <span className="hidden md:inline">Dark</span>
                </>
              ) : (
                <>
                  <Sun className="w-4 h-4 text-amber-400" />
                  <span className="hidden md:inline">Light</span>
                </>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main Layout Container */}
      <main className="max-w-7xl mx-auto w-full px-4 sm:px-6 lg:px-8 py-6 flex-1 flex flex-col gap-6">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Sidebar Controls (4 cols on lg) */}
          <aside className="lg:col-span-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-xs space-y-6">
            <div className="border-b border-slate-100 dark:border-slate-800 pb-3">
              <h2 className="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                Extraction Configuration
              </h2>
              <p className="text-xs text-slate-400 dark:text-slate-500 mt-0.5">Customize parsing parameters & scan depth</p>
            </div>

            <ExtractionSettings
              extractMode={extractMode}
              onExtractModeChange={(m) => {
                setExtractMode(m);
                savePreferences(m, targetInput, scanMode, targetKeywordsInput, keywordTarget, keywordLineOffset, keywordLineCount, keywordLineSeparator, includeKeywordLine);
              }}
              targetInput={targetInput}
              onTargetInputChange={(val) => {
                setTargetInput(val);
                savePreferences(extractMode, val, scanMode, targetKeywordsInput, keywordTarget, keywordLineOffset, keywordLineCount, keywordLineSeparator, includeKeywordLine);
              }}
              targetKeywordsInput={targetKeywordsInput}
              onTargetKeywordsInputChange={(val) => {
                setTargetKeywordsInput(val);
                savePreferences(extractMode, targetInput, scanMode, val, keywordTarget, keywordLineOffset, keywordLineCount, keywordLineSeparator, includeKeywordLine);
              }}
              keywordTarget={keywordTarget}
              onKeywordTargetChange={(kt) => {
                setKeywordTarget(kt);
                savePreferences(extractMode, targetInput, scanMode, targetKeywordsInput, kt, keywordLineOffset, keywordLineCount, keywordLineSeparator, includeKeywordLine);
              }}
              keywordLineOffset={keywordLineOffset}
              onKeywordLineOffsetChange={(offset) => {
                setKeywordLineOffset(offset);
                savePreferences(extractMode, targetInput, scanMode, targetKeywordsInput, keywordTarget, offset, keywordLineCount, keywordLineSeparator, includeKeywordLine);
              }}
              keywordLineCount={keywordLineCount}
              onKeywordLineCountChange={(cnt) => {
                setKeywordLineCount(cnt);
                savePreferences(extractMode, targetInput, scanMode, targetKeywordsInput, keywordTarget, keywordLineOffset, cnt, keywordLineSeparator, includeKeywordLine);
              }}
              keywordLineSeparator={keywordLineSeparator}
              onKeywordLineSeparatorChange={(sep) => {
                setKeywordLineSeparator(sep);
                savePreferences(extractMode, targetInput, scanMode, targetKeywordsInput, keywordTarget, keywordLineOffset, keywordLineCount, sep, includeKeywordLine);
              }}
              includeKeywordLine={includeKeywordLine}
              onIncludeKeywordLineChange={(inc) => {
                setIncludeKeywordLine(inc);
                savePreferences(extractMode, targetInput, scanMode, targetKeywordsInput, keywordTarget, keywordLineOffset, keywordLineCount, keywordLineSeparator, inc);
              }}
              scanMode={scanMode}
              onScanModeChange={(s) => {
                setScanMode(s);
                savePreferences(extractMode, targetInput, s, targetKeywordsInput, keywordTarget, keywordLineOffset, keywordLineCount, keywordLineSeparator, includeKeywordLine);
              }}
              disabled={isProcessing}
            />

            <div className="p-4 bg-blue-50/80 dark:bg-blue-950/40 rounded-xl border border-blue-100/80 dark:border-blue-800/50 space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-bold text-blue-800 dark:text-blue-300 uppercase tracking-wider">
                <Award className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                Pro License Active
              </div>
              <p className="text-xs text-blue-700 dark:text-blue-300 leading-relaxed">
                Unlimited concurrent multi-page processing enabled for <b>ENG Ahmed Bahgat</b>.
              </p>
            </div>
          </aside>

          {/* Main Workspace (8 cols on lg) */}
          <section className="lg:col-span-8 space-y-6">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-xs space-y-6">
              {/* Drop Zone */}
              <DropZone
                files={queuedFiles}
                onFilesAdded={handleFilesAdded}
                onFilesAddedAndExtractDirectly={(newMetas) => {
                  setQueuedFiles((prev) => {
                    const existingIds = new Set(prev.map((m) => m.id));
                    const updated = [...prev];
                    newMetas.forEach((meta) => {
                      if (!existingIds.has(meta.id)) {
                        updated.push(meta);
                        existingIds.add(meta.id);
                      }
                    });
                    setTimeout(() => processPDFs(updated), 50);
                    return updated;
                  });
                }}
                onFileRemoved={handleFileRemoved}
                onClearAll={handleClearAll}
                disabled={isProcessing}
              />

              {/* Action Bar */}
              <div className="btn-group flex flex-wrap gap-3 pt-2">
                <button
                  id="btnSubmit"
                  onClick={() => processPDFs()}
                  disabled={isProcessing || queuedFiles.length === 0}
                  className={`flex-1 flex items-center justify-center gap-2.5 px-6 py-3.5 rounded-xl font-bold text-sm text-white shadow-md transition-all cursor-pointer ${
                    isProcessing || queuedFiles.length === 0
                      ? 'bg-slate-300 dark:bg-slate-800 text-slate-500 dark:text-slate-600 cursor-not-allowed shadow-none'
                      : 'bg-blue-600 hover:bg-blue-700 active:scale-[0.99] shadow-blue-500/25'
                  }`}
                >
                  {isProcessing ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      Extracting Data...
                    </>
                  ) : (
                    <>
                      <Zap className="w-4 h-4 fill-white" />
                      Extract & Download Excel (.xlsx)
                    </>
                  )}
                </button>

                {isProcessing && (
                  <>
                    <button
                      type="button"
                      onClick={isExtractPaused ? resumeProcessing : pauseProcessing}
                      className={`px-4 py-3.5 text-white rounded-xl font-semibold text-sm transition-colors flex items-center justify-center gap-1.5 cursor-pointer shadow-sm ${
                        isExtractPaused
                          ? 'bg-emerald-600 hover:bg-emerald-700'
                          : 'bg-amber-500 hover:bg-amber-600'
                      }`}
                    >
                      {isExtractPaused ? (
                        <>
                          <Play className="w-4 h-4" />
                          Resume
                        </>
                      ) : (
                        <>
                          <Pause className="w-4 h-4" />
                          Pause
                        </>
                      )}
                    </button>
                    <button
                      id="btnCancel"
                      onClick={abortProcessing}
                      className="btn-cancel px-5 py-3.5 bg-red-600 hover:bg-red-700 text-white rounded-xl font-semibold text-sm transition-colors flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
                    >
                      <XCircle className="w-4 h-4" />
                      Cancel
                    </button>
                  </>
                )}

                {queuedFiles.length > 0 && !isProcessing && (
                  <button
                    onClick={handleClearAll}
                    className="px-4 py-3.5 bg-slate-800 hover:bg-slate-900 dark:bg-slate-700 dark:hover:bg-slate-600 text-white rounded-xl font-semibold text-sm transition-colors flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
                  >
                    <Trash2 className="w-4 h-4" />
                    Clear Queue
                  </button>
                )}

                {!isProcessing && hasReport && extractedData.length > 0 && (
                  <button
                    id="btnRedownload"
                    onClick={handleRedownload}
                    className="btn-redownload px-5 py-3.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-semibold text-sm transition-colors flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
                  >
                    <Download className="w-4 h-4" />
                    Re-download Last Report
                  </button>
                )}
              </div>

              {/* Performance safeguard: option to hide results table during heavy runs */}
              <label className="flex items-center gap-2 text-[11px] font-medium text-slate-600 dark:text-slate-400 cursor-pointer w-fit">
                <input
                  type="checkbox"
                  checked={hideResultsDuringRun}
                  onChange={(e) => setHideResultsDuringRun(e.target.checked)}
                  className="w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-600 text-blue-600 focus:ring-blue-500 cursor-pointer"
                />
                <span>Hide results table while extracting (recommended for large batches)</span>
              </label>

              {/* Progress Bar & Status */}
              {(isProcessing || progressPercent > 0 || statusMessage) && (
                <div className="space-y-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                  <div
                    id="progressContainer"
                    className="progress-container w-full bg-slate-100 dark:bg-slate-800 rounded-full h-3 overflow-hidden border border-slate-200 dark:border-slate-700"
                  >
                    <div
                      id="progressBar"
                      className={`progress-bar h-full transition-all duration-200 ease-out rounded-full ${
                        isExtractPaused ? 'bg-amber-500' : 'bg-blue-600'
                      }`}
                      style={{ width: `${progressPercent}%` }}
                    />
                  </div>

                  {statusMessage && (
                    <div
                      id="statusMessage"
                      className="status text-center text-xs font-semibold text-slate-700 dark:text-slate-300 flex items-center justify-center gap-2 pt-1"
                    >
                      {statusMessage.includes('Completed') || statusMessage.includes('Done') ? (
                        <CheckCircle className="w-4 h-4 text-emerald-600 dark:text-emerald-400 inline" />
                      ) : statusMessage.includes('cancelled') || statusMessage.includes('paused') ? (
                        <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 inline" />
                      ) : (
                        <Activity className="w-4 h-4 text-blue-600 dark:text-blue-400 animate-spin" />
                      )}
                      <span>{statusMessage}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Live Results Preview Table */}
            <ResultsTable
              data={extractedData}
              onDownload={handleRedownload}
              onClear={handleClearExtractedData}
              processingTimeSec={processingTimeSec}
              defaultExpanded={false}
              forceHidden={hideResultsDuringRun && isProcessing}
            />
          </section>
        </div>
      </main>

      {/* Footer Status Bar */}
      <footer className="bg-slate-900 border-t border-slate-800 py-3.5 px-4 sm:px-8 text-xs text-slate-400 mt-auto">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2">
          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-4 sm:gap-6 text-[11px]">
            <span>Worker Threads: <b className="text-slate-200">{workerThreads} Active</b></span>
            <span>Elapsed: <b className="text-slate-200">{processingTimeSec ? `${processingTimeSec}s` : '0.00s'}</b></span>
            <span>Status: <b className="text-emerald-400">Ready</b></span>
          </div>
          <div className="flex items-center gap-3 text-[11px]">
            {typeof window !== 'undefined' && window.desktopAPI?.isDesktop && (
              <button
                type="button"
                disabled={isCheckingUpdates}
                onClick={async () => {
                  setIsCheckingUpdates(true);
                  try {
                    await window.desktopAPI?.checkForUpdates();
                  } finally {
                    setIsCheckingUpdates(false);
                  }
                }}
                className="px-2.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-60 text-slate-200 font-semibold transition-colors cursor-pointer inline-flex items-center gap-1"
              >
                {isCheckingUpdates ? 'Checking...' : `Check Updates${desktopVersion ? ` (v${desktopVersion})` : ''}`}
              </button>
            )}
            <span className="text-slate-300 font-medium">
              Pro PDF Data Extractor &copy; Developed by ENG Ahmed Bahgat
            </span>
          </div>
        </div>
      </footer>

      {/* User Guide Modal Dialog */}
      <UserGuideModal
        isOpen={isUserGuideOpen}
        onClose={() => setIsUserGuideOpen(false)}
      />
    </div>
  );
}

