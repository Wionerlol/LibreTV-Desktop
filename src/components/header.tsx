'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { ThemeToggle } from './theme';
import { SourceManagerDrawer } from './source-manager';
import { HistoryPanel } from './history-panel';
import { requestShowDownloadManager } from './download-manager';
import { Icon } from './icon';
import { SearchHistoryDropdown, useSearchHistory } from './search-history';
import { cn } from '@/lib/utils';

/** 顶部导航：Logo、搜索框（首页外）、历史、设置 */
export function Header({ showSearch = false, view = "" }: { view?: string; showSearch?: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searchOpen, expand] = useState(false);
  const [count, setCount] = useState('');
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    function focus(e:KeyboardEvent) {
      if (e.isComposing || !e.ctrlKey || e.key.toLowerCase() !== 'k' || document.querySelector('dialog[open], [aria-modal=true]')) return;
      e.preventDefault();
      expand(true);
      requestAnimationFrame(() => field.current?.focus());
    }
    function update(e:Event) {
      const {active,attention} = (e as CustomEvent).detail;
      setCount((active || '') + (attention ? ' !' : ''));
    }
    const history = () => setHistoryOpen(true);
    window.addEventListener('libretv:open-history',history);
    window.addEventListener('keydown',focus);
    window.addEventListener('libretv:downloads-updated',update);
    return () => {
      window.removeEventListener('libretv:open-history',history);
      window.removeEventListener('keydown',focus);
      window.removeEventListener('libretv:downloads-updated',update);
    };
  },[]);
  const pages = [['/', '首页',''],['/?view=discover','发现','discover'],['/?view=charts','榜单','charts'],['/live','直播','live'],['/?view=library','我的片库','library']];
  const here = pathname === '/' ? view : pathname.slice(1);
  // 与首页搜索框共用同一套「最近搜索」下拉逻辑
  const searchHistory = useSearchHistory(query);

  const submitSearch = (text: string) => {
    const q = text.trim().slice(0, 100);
    if (!q) return;
    searchHistory.close();
    expand(false);
    field.current?.blur();
    router.push(`/?s=${encodeURIComponent(q)}`);
    // 顶栏搜索一并写入最近搜索（此前只有首页会记录）
    searchHistory.record(q);
  };

  const pickHistory = (text: string) => {
    setQuery(text);
    submitSearch(text);
  };

  return (
    <>
      <header className="sticky top-0 z-40 bg-surface/90 backdrop-blur border-b border-line">
        <div className="max-w-screen-2xl mx-auto px-3 h-16 flex items-center gap-1 lg:gap-4">
          <Link href="/" aria-label="LibreTV 首页" className="flex items-center shrink-0">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/icons/icon-512.png" alt="LibreTV" className="w-7 h-7 rounded-lg" />
          </Link>

          <nav className="hidden md:flex shrink-0">
            {pages.map(([href,name,id])=><HeaderLink key={href} href={href} active={here===id}>{name}</HeaderLink>)}
          </nav>
          <details className="md:hidden relative">
            <summary className="cursor-pointer text-sm whitespace-nowrap">{pages.find(p=>p[2]===here)?.[1] || '导航'}</summary>
            <nav className="absolute top-9 bg-surface p-3 shadow-xl rounded-lg grid w-36">
              {pages.map(([href,name,id])=><HeaderLink key={href} href={href} active={here===id}>{name}</HeaderLink>)}
            </nav>
          </details>
          <button aria-label="展开搜索" className="lg:hidden p-2" onClick={()=>{expand(!searchOpen);requestAnimationFrame(()=>field.current?.focus());}}><Icon name="search"/></button>
          {showSearch && (
            <form
              className={cn("lg:block lg:static lg:flex-1 lg:p-0 lg:max-w-md",searchOpen?"absolute inset-x-0 top-full p-3 bg-surface":"hidden")}
              onSubmit={(e) => {
                e.preventDefault();
                submitSearch(query);
              }}
            >
              <div ref={searchHistory.containerRef} className="relative">
                <input ref={field}
                  className={cn(
                    'input w-full h-9',
                    // 展开时：上圆角与外框沿用聚焦样式，底边改为内部分隔线，与下拉拼成同一面板
                    searchHistory.visible &&
                      'rounded-b-none border-accent border-b-line bg-surface-raised focus-visible:ring-0'
                  )}
                  aria-label="搜索影片"
                  placeholder="搜索影片..."
                  value={query}
                  maxLength={100}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    searchHistory.resetActive();
                  }}
                  onFocus={searchHistory.onFocus}
                  onKeyDown={(e) => {if (e.nativeEvent.isComposing) return; if (e.key==='Escape' && !searchHistory.visible) expand(false); searchHistory.onKeyDown(e, pickHistory);}}
                  role="combobox"
                  aria-expanded={searchHistory.visible}
                  aria-controls="header-search-history"
                  aria-autocomplete="list"
                  aria-activedescendant={
                    searchHistory.visible && searchHistory.activeIndex >= 0
                      ? `header-search-history-${searchHistory.activeIndex}`
                      : undefined
                  }
                />
                {searchHistory.visible && (
                  <SearchHistoryDropdown
                    id="header-search-history"
                    matches={searchHistory.matches}
                    activeIndex={searchHistory.activeIndex}
                    onPick={pickHistory}
                    onRemove={searchHistory.remove}
                    onClearAll={searchHistory.clearAll}
                  />
                )}
              </div>
            </form>
          )}

          <div className="flex-1 sm:hidden" />

          <nav className="flex items-center gap-1 ml-auto">
            <IconButton label="观看历史" onClick={() => setHistoryOpen(true)}>
              <Icon name="clock" />
            </IconButton>
            <IconButton label="下载管理" onClick={requestShowDownloadManager}>
              <Icon name="download" />{count}
            </IconButton>
            <ThemeToggle />
            <IconButton label="设置" onClick={() => setSettingsOpen(true)}>
              <Icon name="gear" />
            </IconButton>
          </nav>
        </div>
      </header>

      <SourceManagerDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <HistoryPanel open={historyOpen} onClose={() => setHistoryOpen(false)} />
    </>
  );
}

function HeaderLink({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      className={cn(
        'px-2.5 py-1.5 rounded-md text-sm transition-colors',
        active ? 'text-accent bg-hover' : 'text-muted hover:text-content'
      )}
    >
      {children}
    </Link>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      title={label}
      aria-label={label}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
