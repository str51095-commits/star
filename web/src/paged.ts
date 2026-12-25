import { ref } from 'vue';
import { api, errorMessage } from './api';

/** 可以一直往下翻的列表：搜索条件变了就重新从头加载，旧请求的结果自动丢掉 */
export function usePagedList<T>(url: () => string) {
  const items = ref<T[]>([]);
  const total = ref(0);
  const loading = ref(false);
  const finished = ref(false);
  const error = ref('');
  let seq = 0;

  async function fetchPage(offset: number) {
    const mine = ++seq;
    loading.value = true;
    error.value = '';
    try {
      const u = url();
      const r = await api.get<{ total: number; items: T[] }>(`${u}${u.includes('?') ? '&' : '?'}limit=30&offset=${offset}`);
      if (mine !== seq) return;
      items.value = (offset ? [...items.value, ...r.items] : r.items) as typeof items.value;
      total.value = r.total;
      finished.value = items.value.length >= r.total || !r.items.length;
    } catch (err) {
      if (mine === seq) error.value = errorMessage(err);
    } finally {
      if (mine === seq) loading.value = false;
    }
  }

  return { items, total, loading, finished, error, reload: () => fetchPage(0), more: () => fetchPage(items.value.length) };
}

export function debounce(fn: () => void, ms = 250) {
  let t: number | undefined;
  return () => {
    window.clearTimeout(t);
    t = window.setTimeout(fn, ms);
  };
}
