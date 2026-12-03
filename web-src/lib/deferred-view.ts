import { defineAsyncComponent, h, type Component } from 'vue';

const loadingComponent = () => h('p', { class: 'view-load-status', role: 'status' }, '正在打开页面…');
const errorComponent = () => h('section', { class: 'view-load-status', role: 'alert' }, [
  h('p', '页面暂时打不开。'),
  h('button', { class: 'btn', type: 'button', onClick: () => location.reload() }, '刷新页面'),
]);

export function deferredView<T extends Component>(loader: () => Promise<{ default: T }>): T {
  return defineAsyncComponent({ loader, loadingComponent, errorComponent, delay: 0 });
}
