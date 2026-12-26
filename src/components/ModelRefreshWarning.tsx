export function ModelRefreshWarning({ error, cached }: { error: string | null; cached: boolean }) {
  if (!error) return null;
  return (
    <div role="status" className="model-refresh-warning" title={error}>
      模型刷新失败{cached ? "，当前显示缓存" : ""}。{error}
    </div>
  );
}
