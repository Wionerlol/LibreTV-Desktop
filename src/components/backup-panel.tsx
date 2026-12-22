'use client';

import { useEffect, useState } from 'react';
import { createBackup, dailyBackup, listBackups, restoreBackup, type RestoreScope } from '@/lib/backup';
import { useAuth } from './auth';
import { useToast } from './toast';
import { ConfirmDialog } from './confirm-dialog';
import { SectionTitle } from './settings-shared';

export function useProtection() {
  const { verified } = useAuth();
  const { toast } = useToast();
  useEffect(() => {
    if (!verified) return;
    let warned = false;
    const check = () => {
      void dailyBackup().catch(() => {
        if (!warned) toast('本机自动备份失败，请检查可用空间并手动导出。', 'warning');
        warned = true;
      });
    };
    check();
    const timer = setInterval(check, 15 * 60 * 1000);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [verified, toast]);
}

const ranges = {
  history: '旧版历史与分集进度',
  viewing: '观看轮次与人工纠正',
  library: '片库与片单',
  preferences: '应用偏好（会替换备份中包含的选项）',
  sources: '来源与订阅（仅在本机为空时恢复）',
};

export function BackupPanel() {
  const { toast } = useToast();
  const { verified, openLogin } = useAuth();
  const [points, setPoints] = useState<Awaited<ReturnType<typeof listBackups>>>([]);
  const [free, setFree] = useState<number>();
  const [includeSources, setInclude] = useState(false);
  const [scope, setScope] = useState<RestoreScope>({
    history: true, viewing: true, library: true, preferences: false, sources: false,
  });
  const [pending, setPending] = useState<{ content: string; summary: string }>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!verified) return;
    listBackups().then(setPoints).catch(() => toast('无法读取本机备份', 'error'));
    navigator.storage?.estimate().then(({ quota, usage }) => {
      if (quota !== undefined && usage !== undefined) setFree(quota - usage);
    }).catch(() => {});
  }, [verified, toast]);

  async function save() {
    if (!verified) return openLogin();
    try {
      const content = await createBackup(includeSources);
      const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `LibreTV-Settings_${Date.now()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      toast('无法导出备份，请检查本机数据与可用空间', 'error');
    }
  }

  async function inspect(input: string | File) {
    if (!verified) return openLogin();
    if (!Object.values(scope).some(Boolean)) return toast('请先选择恢复范围', 'warning');
    setBusy(true);
    try {
      const content = typeof input === 'string' ? input : await input.text();
      const r = await restoreBackup(content, scope);
      const summary = `新增 ${r.added}，已有 ${r.existing}，冲突 ${r.conflicts}，异常 ${r.invalid}，超出旧历史容量 ${r.capacity}。共跳过 ${r.existing+r.conflicts+r.invalid+r.capacity} 条。另恢复 ${r.settings} 项设置。`;
      setPending({ content, summary });
    } catch {
      toast('无法预览，请检查文件格式、本机数据或恢复范围', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (!pending || busy) return;
    if (!verified) return openLogin();
    setBusy(true);
    try {
      const r = await restoreBackup(pending.content, scope, false);
      setPending(undefined);
      toast(`新增 ${r.added} 条，保留本机冲突项 ${r.conflicts} 条，恢复设置 ${r.settings} 项。`, 'success');
      window.location.reload();
    } catch {
      toast('恢复未完成，请检查空间。已写入的条目在重试时会跳过。', 'error');
      setPending(undefined);
      setBusy(false);
    }
  }

  return <section className="space-y-4 text-sm">
    <SectionTitle title="数据与备份" hint="自动备份只存本机，保留升级保护点和近期变更。视频、缓存、凭证及来源地址默认不随备份迁移。" />
    <label className="flex gap-2 text-xs text-muted"><input type="checkbox" checked={includeSources} onChange={e => setInclude(e.target.checked)} />
      另导出来源和订阅配置，可能包含私人地址与密钥，请勿分享
    </label>
    <button className="btn-ghost w-full" onClick={save}>导出备份</button>
    <fieldset className="space-y-2" disabled={busy || !!pending}>
      <legend className="font-medium">选择恢复范围</legend>
      {(Object.keys(ranges) as (keyof RestoreScope)[]).map(k =>
        <label key={k} className="flex gap-2 text-xs text-muted"><input type="checkbox" checked={scope[k]}
          onChange={e => setScope({ ...scope, [k]: e.target.checked })} />{ranges[k]}</label>)}
      <label className="btn-ghost w-full cursor-pointer">选择文件预览
        <input type="file" accept=".json,application/json" className="hidden" onChange={e => {
          const f = e.target.files?.[0];
          if (f) void inspect(f);
          e.target.value = '';
        }} />
      </label>
      <h3 className="pt-3 font-medium">本机恢复点</h3>
      <p className="text-xs text-muted">含历史、进度、片库和偏好，不含片源配置。存储配额剩余 {free == null ? '未知' : Math.floor(free / 1048576) + ' MB'}</p>
      {points.map(p => <button key={p.id} className="btn-ghost w-full justify-between text-xs" onClick={() => inspect(p.content)}>
        <span>{p.id === 'upgrade' ? '升级前' : p.id === 'import' ? '导入前' : '日常'} · {new Date(p.at).toLocaleString()}</span>
        <span>{Math.ceil(p.bytes / 1024)} KB · 预览</span>
      </button>)}
    </fieldset>
    <ConfirmDialog open={!!pending} danger title="确认恢复所选数据？"
      message={pending?.summary + ' 只补充缺失记录，冲突保留本机。敏感来源可能需要重新配置。完成后刷新页面。'}
      confirmLabel={busy ? '恢复中…' : '确认恢复'} onCancel={() => { if (!busy) setPending(undefined); }} onConfirm={confirm} />
  </section>;
}
