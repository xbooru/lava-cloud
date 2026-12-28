import './style.css';

type User = { id: string; email: string; name: string };
type Note = { id: string; title: string; text: string; createdAt: string; updatedAt: string };
type Attachment = { id: string; filename: string; mime: string; size: number; kind: 'image' | 'video'; createdAt: string; url: string };
type View = 'notes' | 'media';

type Child = Node | string | number | null | undefined | false;
type Props = Record<string, unknown>;

const app = document.querySelector<HTMLDivElement>('#app')!;
const state: {
  user: User | null;
  notes: Note[];
  attachments: Attachment[];
  view: View;
  search: string;
  authMode: 'login' | 'register';
  busy: boolean;
} = {
  user: null,
  notes: [],
  attachments: [],
  view: 'notes',
  search: '',
  authMode: 'login',
  busy: false,
};

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = String(value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    else if (key in el) (el as unknown as Record<string, unknown>)[key] = value;
    else el.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function toast(message: string): void {
  const node = h('div', { class: 'toast', role: 'status' }, message);
  document.body.append(node);
  window.setTimeout(() => node.remove(), 3200);
}

async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (typeof options.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    if (response.status === 401 && path !== '/api/auth/login' && path !== '/api/auth/register' && state.user) {
      state.user = null;
      render();
    }
    throw new Error(typeof data.error === 'string' ? data.error : `Ошибка ${response.status}`);
  }
  return data as T;
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
}

async function loadData(): Promise<void> {
  const [notesResponse, mediaResponse] = await Promise.all([
    api<{ notes: Note[] }>('/api/notes'),
    api<{ attachments: Attachment[] }>('/api/attachments'),
  ]);
  state.notes = notesResponse.notes;
  state.attachments = mediaResponse.attachments;
}

function renderAuth(): void {
  const register = state.authMode === 'register';
  const formError = h('p', { class: 'form-error', role: 'alert' });
  const submit = h('button', { class: 'btn primary wide', type: 'submit' }, register ? 'Создать аккаунт' : 'Войти');

  const form = h('form', {
    class: 'auth-form',
    onSubmit: async (event: Event) => {
      event.preventDefault();
      if (state.busy) return;
      state.busy = true;
      submit.disabled = true;
      formError.textContent = '';
      try {
        const body: Record<string, string> = { email: String((form.elements.namedItem('email') as HTMLInputElement).value), password: String((form.elements.namedItem('password') as HTMLInputElement).value) };
        if (register) body.name = String((form.elements.namedItem('name') as HTMLInputElement).value);
        const data = await api<{ user: User }>(register ? '/api/auth/register' : '/api/auth/login', { method: 'POST', body: JSON.stringify(body) });
        state.user = data.user;
        state.view = 'notes';
        await loadData();
        render();
      } catch (error) {
        formError.textContent = (error as Error).message;
      } finally {
        state.busy = false;
        submit.disabled = false;
      }
    },
  }, register
    ? h('label', { class: 'field' }, h('span', {}, 'Имя'), h('input', { name: 'name', autocomplete: 'name', placeholder: 'Как вас называть' }))
    : null,
    h('label', { class: 'field' }, h('span', {}, 'E-mail'), h('input', { name: 'email', type: 'email', autocomplete: 'email', required: true, placeholder: 'you@example.com' })),
    h('label', { class: 'field' }, h('span', {}, 'Пароль'), h('input', { name: 'password', type: 'password', autocomplete: register ? 'new-password' : 'current-password', required: true, minlength: 6, placeholder: 'Минимум 6 символов' })),
    formError,
    submit);

  const tab = (mode: 'login' | 'register', label: string) => h('button', {
    type: 'button',
    class: `auth-tab${state.authMode === mode ? ' active' : ''}`,
    onClick: () => { state.authMode = mode; renderAuth(); },
  }, label);

  app.replaceChildren(
    h('main', { class: 'auth-screen' },
      h('div', { class: 'auth-glow' }),
      h('section', { class: 'auth-card' },
        h('div', { class: 'auth-mark' }, 'L'),
        h('div', { class: 'eyebrow' }, 'СЕРВЕРНОЕ ЯДРО LAVA'),
        h('h1', {}, 'Lava Cloud'),
        h('p', { class: 'lede' }, 'Заметки, фото и видео — в личном облаке. Данные хранятся на сервере и доступны с любого устройства.'),
        h('div', { class: 'auth-tabs' }, tab('login', 'Вход'), tab('register', 'Регистрация')),
        form,
        h('p', { class: 'small' }, 'Демо: зарегистрируйте аккаунт — он останется на сервере.'))));
  (form.querySelector<HTMLInputElement>('input') as HTMLInputElement | null)?.focus();
}

function render(): void {
  if (!state.user) { renderAuth(); return; }
  const user = state.user;
  const header = h('header', { class: 'topbar' },
    h('div', { class: 'brand' }, h('span', { class: 'brand-mark' }, 'L'), h('span', { class: 'brand-name' }, 'Lava Cloud')),
    h('div', { class: 'account' },
      h('span', { class: 'who' }, user.name || user.email),
      h('button', { class: 'btn subtle small-btn', type: 'button', onClick: async () => {
        try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* logout is best-effort */ }
        state.user = null; state.notes = []; state.attachments = []; state.search = ''; render();
      } }, 'Выйти')));
  const tab = (view: View, label: string, count?: number) => h('button', {
    type: 'button', class: `tab${state.view === view ? ' active' : ''}`,
    onClick: () => { state.view = view; render(); },
  }, label, count === undefined ? null : h('span', { class: 'tab-count' }, String(count)));

  const tabs = h('nav', { class: 'tabs', 'aria-label': 'Разделы' },
    tab('notes', 'Заметки', state.notes.length),
    tab('media', 'Фото и видео', state.attachments.length));

  const content = h('section', { class: 'content' });
  if (state.view === 'notes') renderNotes(content); else renderMedia(content);
  app.replaceChildren(h('div', { class: 'shell' }, header, tabs, content));
}

function renderNotes(content: HTMLElement): void {
  const searchInput = h('input', { class: 'search', type: 'search', placeholder: 'Поиск по заголовку и тексту…', value: state.search, 'aria-label': 'Поиск по заметкам' });
  const list = h('div', { class: 'note-list' });
  let timer: number | undefined;
  searchInput.addEventListener('input', () => {
    state.search = searchInput.value;
    window.clearTimeout(timer);
    timer = window.setTimeout(async () => {
      try {
        const data = await api<{ notes: Note[] }>(`/api/notes?q=${encodeURIComponent(state.search)}`);
        state.notes = data.notes;
        renderNoteCards(list);
      } catch (error) { toast((error as Error).message); }
    }, 250);
  });
  renderNoteCards(list);
  content.append(
    h('div', { class: 'view-head' },
      h('div', { class: 'eyebrow' }, 'ЗАМЕТКИ'),
      h('h1', {}, 'Мои записи'),
      h('p', { class: 'lede' }, 'Создавайте заметки, ищите по тексту — всё сохраняется на сервере.')),
    h('div', { class: 'toolbar' }, searchInput, h('button', { class: 'btn primary', type: 'button', onClick: () => openEditor(null) }, '＋ Заметка')),
    list);
}

function renderNoteCards(list: HTMLElement): void {
  list.replaceChildren();
  if (state.notes.length === 0) {
    list.append(h('div', { class: 'empty' }, h('div', { class: 'empty-icon' }, '✦'), h('h2', {}, state.search ? 'Ничего не найдено' : 'Пока нет заметок'), h('p', {}, state.search ? 'Попробуйте другой запрос.' : 'Нажмите «＋ Заметка», чтобы создать первую.')));
    return;
  }
  for (const note of state.notes) {
    const snippet = note.text.trim().replace(/\s+/g, ' ').slice(0, 160) || 'Пустая заметка';
    list.append(h('article', { class: 'note-card', tabIndex: 0, role: 'button', onClick: () => openEditor(note), onKeydown: (event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openEditor(note); } } },
      h('h2', { class: 'note-title' }, note.title),
      h('p', { class: 'note-snippet' }, snippet),
      h('div', { class: 'note-meta' }, `Изменена ${formatDate(note.updatedAt)}`)));
  }
}

function openEditor(note: Note | null): void {
  const titleInput = h('input', { class: 'editor-title', placeholder: 'Заголовок', value: note?.title ?? '', maxlength: 200 });
  const textArea = h('textarea', { class: 'editor-text', placeholder: 'Текст заметки…', value: note?.text ?? '' });
  const formError = h('p', { class: 'form-error', role: 'alert' });
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Сохранить');
  const overlay = h('div', { class: 'editor-overlay' });
  const panel = h('form', {
    class: 'editor-panel',
    onSubmit: async (event: Event) => {
      event.preventDefault();
      if (state.busy) return;
      state.busy = true; save.disabled = true; formError.textContent = '';
      try {
        const body = JSON.stringify({ title: titleInput.value, text: textArea.value });
        if (note) await api(`/api/notes/${note.id}`, { method: 'PATCH', body });
        else await api('/api/notes', { method: 'POST', body });
        overlay.remove();
        await loadData();
        render();
      } catch (error) { formError.textContent = (error as Error).message; }
      finally { state.busy = false; save.disabled = false; }
    },
  },
  h('div', { class: 'editor-head' }, h('div', { class: 'eyebrow' }, note ? 'РЕДАКТОР' : 'НОВАЯ ЗАМЕТКА'), h('button', { class: 'btn subtle small-btn', type: 'button', onClick: () => overlay.remove() }, 'Закрыть')),
  titleInput, textArea, formError,
  h('div', { class: 'editor-actions' }, save,
    note ? h('button', { class: 'btn danger', type: 'button', onClick: async () => {
      if (!window.confirm('Удалить эту заметку?')) return;
      try { await api(`/api/notes/${note.id}`, { method: 'DELETE' }); overlay.remove(); await loadData(); render(); }
      catch (error) { formError.textContent = (error as Error).message; }
    } }, 'Удалить') : null));
  overlay.append(panel);
  overlay.addEventListener('click', (event: Event) => { if (event.target === overlay) overlay.remove(); });
  document.body.append(overlay);
  titleInput.focus();
}

function renderMedia(content: HTMLElement): void {
  const status = h('p', { class: 'upload-status', role: 'status' });
  const fileInput = h('input', { type: 'file', accept: 'image/*,video/*', multiple: true, class: 'file-input', 'aria-label': 'Выбрать фото или видео' });
  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files ?? []);
    fileInput.value = '';
    if (files.length) void uploadFiles(files, status);
  });
  const uploadLabel = h('label', { class: `btn primary${state.busy ? ' disabled' : ''}` }, '＋ Фото или видео', fileInput);
  const grid = h('div', { class: 'media-grid' });
  renderGallery(grid);
  content.append(
    h('div', { class: 'view-head' },
      h('div', { class: 'eyebrow' }, 'МЕДИАТЕКА'),
      h('h1', {}, 'Фото и видео'),
      h('p', { class: 'lede' }, 'Выберите камеру или галерею телефона. Файлы уходят на сервер и доступны с других устройств.')),
    h('div', { class: 'toolbar' }, uploadLabel, status),
    grid);
}

function renderGallery(grid: HTMLElement): void {
  grid.replaceChildren();
  if (state.attachments.length === 0) {
    grid.append(h('div', { class: 'empty wide-empty' }, h('div', { class: 'empty-icon' }, '▣'), h('h2', {}, 'Пока пусто'), h('p', {}, 'Нажмите «＋ Фото или видео» — откроется камера или галерея телефона.')));
    return;
  }
  for (const attachment of state.attachments) {
    const media = attachment.kind === 'image'
      ? h('img', { src: attachment.url, alt: attachment.filename, loading: 'lazy' })
      : h('video', { src: attachment.url, controls: true, preload: 'metadata', playsInline: true });
    const del = h('button', { class: 'media-del', type: 'button', title: 'Удалить файл', 'aria-label': `Удалить ${attachment.filename}`, onClick: async (event: Event) => {
      event.preventDefault(); event.stopPropagation();
      if (!window.confirm('Удалить этот файл?')) return;
      try { await api(`/api/attachments/${attachment.id}`, { method: 'DELETE' }); await loadData(); render(); }
      catch (error) { toast((error as Error).message); }
    } }, '×');
    grid.append(h('figure', { class: `media-card media-${attachment.kind}` },
      media,
      h('figcaption', { class: 'media-meta' },
        h('div', { class: 'media-info' }, h('span', { class: 'media-name' }, attachment.filename), h('span', { class: 'media-size' }, formatSize(attachment.size))), del)));
  }
}

async function uploadFiles(files: File[], status: HTMLElement): Promise<void> {
  if (state.busy) return;
  state.busy = true;
  status.textContent = `Загружаю 0 из ${files.length}…`;
  let uploaded = 0;
  try {
    for (const file of files) {
      status.textContent = `Загружаю ${uploaded + 1} из ${files.length}: ${file.name}`;
      const form = new FormData();
      form.append('file', file);
      await api('/api/attachments', { method: 'POST', body: form });
      uploaded += 1;
    }
    await loadData();
    render();
    toast(uploaded === 1 ? 'Файл загружен' : `Загружено файлов: ${uploaded}`);
  } catch (error) {
    toast((error as Error).message);
    await loadData().catch(() => undefined);
    render();
  } finally {
    state.busy = false;
  }
}

async function boot(): Promise<void> {
  try {
    const data = await api<{ user: User | null }>('/api/auth/me');
    state.user = data.user;
    if (state.user) await loadData();
  } catch { state.user = null; }
  render();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  }
}

void boot();
