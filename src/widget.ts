import type { ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import {
  foregroundAnsi,
  Loader,
  mixColors,
  parseColor,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui';
import { stripVTControlCharacters } from 'node:util';
import type { AgentWidgetSnapshot } from './core.js';
import {
  agentStatusColor,
  renderAgentBadge,
  resolveAgentColor,
  sanitizeAgentText as sanitize,
} from './color.js';

const WIDGET_KEY = 'pi-subagents';
const MAX_COLLAPSED_LINES = 12;
const PARENT_RESERVED_LINES = 10;
// Radius-style flowing bands, narrowed to fit the six-letter title.
const TITLE_COLORS = ['#4d9abf', '#83ccd2', '#f1be57', '#f09082'].map((hex) => parseColor(hex));
const TITLE_CHARS_PER_COLOR = 2;
const TITLE_CHARS_PER_SECOND = 4;
const SUMMARY_STATUSES = ['running', 'completed', 'errored', 'interrupted'] as const;
export type AgentStatusCounts = Readonly<Record<(typeof SUMMARY_STATUSES)[number], number>>;
const EMPTY_STATUS_COUNTS: AgentStatusCounts = {
  running: 0,
  completed: 0,
  errored: 0,
  interrupted: 0,
};
// Use the same frames and animation clock as Pi's WorkingStatusIndicator.
class AgentSpinner extends Loader {
  frame(): string {
    return this.getRenderedIndicator();
  }
}

type WidgetComponent = Component & { dispose(): void };
interface Mount {
  tui?: TUI;
  theme?: Theme;
  disposed: boolean;
  renderFailed: boolean;
  expanded: boolean;
  renderWidth?: number;
  footerY?: number;
  footerPress?: TuiMouseEvent;
  component: WidgetComponent;
}

interface WidgetLayout {
  count: number;
  expanded: boolean;
  canExpand: boolean;
  footerY?: number;
}

function preview(value: string | undefined): string | undefined {
  return value === undefined
    ? undefined
    : stripVTControlCharacters(value)
        .split(/\r\n?|\n|\u0085|\u2028|\u2029/u)
        .map(sanitize)
        .find(Boolean);
}

function activity(snapshot: AgentWidgetSnapshot): string | undefined {
  if (snapshot.status === 'pending_init') return 'initializing…';
  const names = snapshot.activeTools.map(sanitize).filter(Boolean);
  if (names.length) return [...new Set(names)].join(', ') + '...';
  return preview(snapshot.responsePreview);
}

// Native truncation can add reset escapes even to plain text; do not feed those into a theme.
function fitText(text: string, width: number): string {
  return stripVTControlCharacters(truncateToWidth(text, width, '…'));
}

function paint(
  theme: Theme | undefined,
  color: 'accent' | 'dim' | 'warning' | 'error' | 'success',
  text: string,
): string {
  return theme ? theme.fg(color, text) : text;
}

function tokenText(
  snapshot: AgentWidgetSnapshot,
  theme: Theme | undefined,
  compact = false,
): string {
  const count = snapshot.tokens;
  if (count === undefined || !Number.isFinite(count) || count <= 0) return '';
  const amount =
    count >= 1_000_000
      ? `${(count / 1_000_000).toFixed(1)}M`
      : count >= 1_000
        ? `${(count / 1_000).toFixed(1)}k`
        : String(count);
  const annotations: string[] = [];
  const percent = snapshot.contextUsage?.percent;
  if (typeof percent === 'number' && Number.isFinite(percent) && percent >= 0) {
    const color = percent >= 85 ? 'error' : percent >= 70 ? 'warning' : 'dim';
    annotations.push(paint(theme, color, `${Math.round(percent)}%`));
  }
  const compactions = snapshot.compactionCount;
  if (compactions !== undefined && Number.isFinite(compactions) && compactions > 0)
    annotations.push(paint(theme, 'dim', `↓${compactions}`));
  const annotation = annotations.length
    ? `${compact ? '' : ' '}(${annotations.join(compact ? '·' : ' · ')})`
    : '';
  return paint(theme, 'dim', amount + (compact ? '' : ' token')) + annotation;
}

function formatElapsed(elapsedMs: number | undefined): string {
  if (elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < 0) return '';
  const totalSeconds = Math.floor(elapsedMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const seconds = totalSeconds % 60;
  return [hours ? `${hours}h` : '', minutes ? `${minutes}m` : '', `${seconds}s`]
    .filter(Boolean)
    .join(' ');
}

function modelText(snapshot: AgentWidgetSnapshot, width: number): string {
  const base = [sanitize(snapshot.provider ?? ''), sanitize(snapshot.modelId ?? '')]
    .filter(Boolean)
    .join('/');
  const thinking = sanitize(snapshot.thinking ?? '');
  const suffix = thinking ? `/${thinking}` : '';
  const baseWidth = width - visibleWidth(suffix);
  // The model ID may be clipped, but its separately supplied thinking suffix is reserved.
  return baseWidth > 0 ? fitText(base, baseWidth) + suffix : fitText(suffix, width);
}

function agentHeader(
  snapshot: AgentWidgetSnapshot,
  width: number,
  prefix: string,
  theme: Theme | undefined,
  color: string | undefined,
): string {
  const name = sanitize(snapshot.taskName);
  const nameWidth = visibleWidth(name);
  const minNameWidth = Math.min(nameWidth, 4);
  const badgePadding = color ? 2 : 0;
  const thinking = sanitize(snapshot.thinking ?? '');
  const duration = formatElapsed(snapshot.elapsedMs);
  const tail = [tokenText(snapshot, theme), duration ? paint(theme, 'dim', duration) : '']
    .filter(Boolean)
    .join(' · ');
  const hasModel = Boolean(snapshot.provider || snapshot.modelId || thinking);
  const suffixWidth = thinking ? visibleWidth(`/${thinking}`) : 0;
  const fixedWidth = visibleWidth(prefix) + visibleWidth(tail) + (tail ? 3 : 0) + badgePadding;
  const nameBudget = width - fixedWidth - (hasModel ? 3 + suffixWidth : 0);
  if (nameBudget >= minNameWidth) {
    // Keep statistics and /thinking intact; use only the remaining columns for the model.
    const shownName = fitText(
      name,
      hasModel ? Math.min(nameBudget, Math.max(8, Math.floor(width / 4))) : nameBudget,
    );
    const modelBudget = width - fixedWidth - visibleWidth(shownName) - 3;
    const model = hasModel ? modelText(snapshot, modelBudget) : '';
    return (
      prefix +
      renderAgentBadge(shownName, theme, color) +
      (model ? ` · ${paint(theme, 'dim', model)}` : '') +
      (tail ? ` · ${tail}` : '')
    );
  }

  // Drop badge padding before clipping the name or giving up compact statistics.
  const compactStats = [tokenText(snapshot, theme, true), duration].filter(Boolean).join(' ');
  const compactTail = [thinking ? `/${thinking}` : '', compactStats].filter(Boolean).join(' ');
  const compactWidth = width - visibleWidth(compactTail) - (compactTail ? 1 : 0);
  const compactPadding = compactWidth >= nameWidth + badgePadding ? badgePadding : 0;
  const compactNameBudget = compactWidth - compactPadding;
  if (compactNameBudget >= minNameWidth) {
    const shownName = fitText(name, compactNameBudget);
    const modelBudget =
      width -
      visibleWidth(shownName) -
      compactPadding -
      visibleWidth(compactStats) -
      (compactStats ? 1 : 0) -
      1;
    const model = hasModel ? modelText(snapshot, modelBudget) : '';
    return [
      renderAgentBadge(shownName, theme, color, 'accent', compactPadding > 0),
      model ? paint(theme, 'dim', model) : '',
      compactStats,
    ]
      .filter(Boolean)
      .join(' ');
  }
  const status = snapshot.status === 'pending_init' ? 'initializing' : 'running';
  const statusText =
    duration && nameWidth + status.length + duration.length + 2 <= width
      ? `${status} ${duration}`
      : status;
  return renderAgentBadge(name, theme, color, 'accent', false) + ' ' + paint(theme, 'dim', statusText);
}

function agentsTitle(active: boolean, theme?: Theme): string {
  const mode = active ? theme?.getColorMode?.() : undefined;
  if (!mode) return paint(theme, active ? 'accent' : 'dim', active ? '● Agents' : '○ Agents');
  const cycle = TITLE_COLORS.length * TITLE_CHARS_PER_COLOR;
  // Time, not render count, sets the phase; redraws share the existing spinner clock.
  const offset = (performance.now() / 1000) * TITLE_CHARS_PER_SECOND;
  let title = paint(theme, 'accent', '● ');
  for (const [index, char] of [...'Agents'].entries()) {
    const position = (((index - offset) % cycle) + cycle) % cycle;
    const band = Math.floor(position / TITLE_CHARS_PER_COLOR);
    const t = position / TITLE_CHARS_PER_COLOR - band;
    const color = mixColors(
      TITLE_COLORS[band],
      TITLE_COLORS[(band + 1) % TITLE_COLORS.length],
      t * t * (3 - 2 * t),
      'srgb',
    );
    title += foregroundAnsi(color, mode) + char;
  }
  return title + '\x1b[39m';
}

function heading(width: number, counts: AgentStatusCounts, theme?: Theme): string {
  const active = counts.running > 0;
  const baseColor = active ? 'accent' : 'dim';
  const suffix = ' · /subagents to view details';
  const available = width - visibleWidth(suffix);
  if (available < visibleWidth('● Agents'))
    return paint(theme, baseColor, fitText('/subagents', width));
  const parts = SUMMARY_STATUSES.filter((status) => counts[status] > 0).map((status) =>
    paint(theme, agentStatusColor(status), `${counts[status]} ${status}`),
  );
  const title = [agentsTitle(active, theme), ...parts].join(paint(theme, baseColor, ' · '));
  // Preserve each status's ANSI color while still reserving the command hint.
  return truncateToWidth(title, available, '…') + paint(theme, baseColor, suffix);
}

/** Parent-editor widget. Snapshot sampling and its timer never run from render(). */
export class AgentSummaryWidget {
  private ctx?: ExtensionContext;
  private parentId?: string;
  private maxAgents = 0;
  private snapshots: readonly AgentWidgetSnapshot[] = [];
  private statusCounts: AgentStatusCounts = EMPTY_STATUS_COUNTS;
  private registration?: object;
  private mount?: Mount;
  private timer?: ReturnType<typeof setInterval>;
  private spinner?: AgentSpinner;
  private disposed = false;
  private sampleFailed = false;

  constructor(
    private readonly getSnapshots: () => readonly AgentWidgetSnapshot[],
    private readonly onError: (error: unknown) => void,
    private readonly getStatusCounts?: () => AgentStatusCounts,
    private readonly onBrowse?: (
      ctx: ExtensionContext,
      isMounted: () => boolean,
    ) => void | Promise<void>,
  ) {}

  attach(ctx: ExtensionContext, maxAgents: number): void {
    if (this.disposed) return;
    try {
      if (ctx.mode !== 'tui') {
        this.clearWidget();
        this.ctx = undefined;
        this.parentId = undefined;
        this.snapshots = [];
        this.statusCounts = EMPTY_STATUS_COUNTS;
        return;
      }
      const parentId = ctx.sessionManager.getSessionId();
      if (this.parentId !== parentId) {
        this.clearWidget();
        this.snapshots = [];
        this.statusCounts = EMPTY_STATUS_COUNTS;
      }
      // Pi can supply different contexts and UI wrappers for the same parent TUI.
      this.ctx = ctx;
      this.parentId = parentId;
      this.maxAgents = maxAgents;
      this.refresh();
    } catch (error) {
      this.report(error);
    }
  }

  toggle(ctx: ExtensionContext): boolean {
    try {
      const mount = this.mount;
      if (!mount || !this.isCurrentMount(mount, ctx)) return false;
      return this.toggleLayout(mount, this.layout(mount, this.currentWidth(mount), true));
    } catch (error) {
      this.report(error);
      return false;
    }
  }

  refresh(): void {
    try {
      if (this.disposed || !this.ctx) return;
      if (this.ctx.mode !== 'tui') {
        this.clearWidget();
        return;
      }
      try {
        const snapshots = this.getSnapshots();
        const counts = this.getStatusCounts?.() ?? {
          ...EMPTY_STATUS_COUNTS,
          running: snapshots.length,
        };
        this.snapshots = snapshots;
        this.statusCounts = { ...counts };
        this.sampleFailed = false;
      } catch (error) {
        // Unknown is not empty. Keep the last frame and retry even before the first mount.
        if (!this.sampleFailed) {
          this.sampleFailed = true; // Diagnostics may synchronously reenter refresh().
          this.report(error);
        }
        this.startTimer();
        return;
      }
      if (this.disposed) return;
      if (!this.hasSummary()) {
        this.clearWidget();
        return;
      }
      if (!this.registration) this.registerWidget();
      if (!this.registration) return;
      const mount = this.mount;
      if (mount?.expanded && !this.layout(mount, this.currentWidth(mount)).expanded) {
        mount.expanded = false;
        mount.footerY = undefined;
      }
      if (this.snapshots.length || this.statusCounts.running > 0) this.startTimer();
      else this.stopTimer(); // Keep settled totals visible without a background timer.
      this.syncSpinner();
      this.requestRender();
    } catch (error) {
      this.report(error);
    }
  }

  private hasSummary(): boolean {
    return (
      this.snapshots.length > 0 || SUMMARY_STATUSES.some((status) => this.statusCounts[status] > 0)
    );
  }

  private registerWidget(): void {
    const registration = {};
    this.registration = registration;
    try {
      this.ctx!.ui.setWidget(
        WIDGET_KEY,
        (tui, theme) => {
          const mount: Mount = {
            tui,
            theme,
            disposed: false,
            renderFailed: false,
            expanded: false,
            component: {
              render: (width) => this.render(mount, width),
              handleMouse: (event) => this.handleMouse(mount, event),
              invalidate: () => {
                mount.footerY = undefined;
                mount.footerPress = undefined;
              },
              dispose: () => {
                if (mount.disposed) return;
                mount.disposed = true;
                mount.expanded = false;
                mount.footerY = undefined;
                mount.footerPress = undefined;
                mount.tui = undefined;
                mount.theme = undefined;
                if (this.mount !== mount) return;
                this.mount = undefined;
                if (this.registration === registration) this.registration = undefined;
                this.stopTimer();
              },
            },
          };
          if (this.disposed || this.registration !== registration) mount.component.dispose();
          else {
            this.mount = mount;
            this.syncSpinner(); // Factories may mount after the sampling timer has started.
          }
          return mount.component;
        },
        { placement: 'aboveEditor' },
      );
    } catch (error) {
      this.clearWidget();
      this.report(error);
    }
  }

  private currentWidth(mount: Mount): number {
    return mount.tui?.terminal?.columns ?? mount.renderWidth ?? 2;
  }

  private layout(mount: Mount, width: number, checkDraft = mount.expanded): WidgetLayout {
    const rows = mount.tui?.terminal?.rows;
    // Keep room for the parent editor and status, even when expanded.
    const available =
      typeof rows === 'number' && Number.isFinite(rows)
        ? Math.max(1, Math.floor(rows) - PARENT_RESERVED_LINES)
        : MAX_COLLAPSED_LINES;
    if (width <= 1 || available === 1) return { count: 0, expanded: false, canExpand: false };
    const total = this.snapshots.length;
    const budget = Math.min(MAX_COLLAPSED_LINES, available);
    const overflow = 1 + total * 2 > budget;
    const spare = available - (2 + total * 2);
    const canExpand =
      overflow &&
      total <= this.maxAgents &&
      spare >= 0 &&
      (!checkDraft || this.draftFits(width, rows ?? 0, spare));
    const expanded = mount.expanded && canExpand;
    const count = expanded || !overflow ? total : Math.floor((budget - 2) / 2);
    return { count, expanded, canExpand, footerY: overflow ? 1 + count * 2 : undefined };
  }

  private draftFits(width: number, rows: number, spare: number): boolean {
    // The base reserve covers a one-line input. Budget for extra editor rows near the limit.
    const budget = spare + 1;
    if (budget >= Math.max(5, Math.floor(rows * 0.3))) return true; // Pi caps visible editor rows.
    const draft = this.ctx?.ui.getEditorText?.();
    if (!draft) return true;
    const columns = Math.max(1, width - 1); // Leave space for the cursor.
    // Don't lay out a large expanded paste just to decide whether to open the browser.
    return draft.length <= width * budget * 4 && wrapTextWithAnsi(draft, columns).length <= budget;
  }

  private isCurrentMount(mount: Mount, ctx: ExtensionContext): boolean {
    const attached = this.ctx;
    return (
      !this.disposed &&
      !mount.disposed &&
      this.mount === mount &&
      attached?.mode === 'tui' &&
      attached.sessionManager.getSessionId() === this.parentId &&
      (ctx === attached ||
        (ctx.mode === 'tui' && ctx.sessionManager.getSessionId() === this.parentId))
    );
  }

  private toggleLayout(mount: Mount, layout: WidgetLayout): boolean {
    if (!mount.expanded && !layout.canExpand) return false;
    mount.expanded = !mount.expanded;
    mount.footerY = undefined; // The next frame may put the footer on a different row.
    mount.footerPress = undefined;
    this.requestRender();
    return true;
  }

  private handleMouse(mount: Mount, event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const press = mount.footerPress;
    if (event.type === 'release' && press) {
      // Pi dispatches the synthesized click immediately after release, if there is a click.
      queueMicrotask(() => {
        if (mount.footerPress === press) mount.footerPress = undefined;
      });
    }
    if (event.type === 'press' || event.type === 'drag' || event.type === 'click')
      mount.footerPress = undefined;
    if (
      (event.type !== 'press' && event.type !== 'click') ||
      event.button !== 'left' ||
      event.y !== mount.footerY ||
      !(event.y < event.height) ||
      event.width !== mount.renderWidth ||
      !(event.x >= 0 && event.x < event.width)
    )
      return;
    try {
      const ctx = this.ctx;
      if (!ctx || mount.tui?.mode !== 'fullscreen' || !this.isCurrentMount(mount, ctx)) return;
      // Pi can retarget a click to an older press, and samples may change between frames.
      const width = Math.min(event.width, this.currentWidth(mount));
      if (event.x >= width) return;
      const layout = this.layout(mount, width, mount.expanded || event.type === 'click');
      if (layout.footerY !== event.y || layout.expanded !== mount.expanded) return;
      if (event.type === 'press') mount.footerPress = event;
      else {
        if (
          !press ||
          press.y !== event.y ||
          press.screenX !== event.screenX ||
          press.screenY !== event.screenY
        )
          return;
        if (!this.toggleLayout(mount, layout)) void this.browse(ctx, mount);
      }
      // Handling press lets Pi synthesize click; neither press nor fallback needs a redraw.
      return { handled: true, render: false };
    } catch (error) {
      this.report(error);
    }
  }

  private async browse(ctx: ExtensionContext, mount: Mount): Promise<void> {
    try {
      await this.onBrowse?.(ctx, () => this.mount === mount && !mount.disposed);
    } catch (error) {
      this.report(error);
    }
  }

  private render(mount: Mount, availableWidth: number): string[] {
    const width = Number.isFinite(availableWidth) ? Math.max(0, Math.floor(availableWidth)) : 0;
    mount.renderWidth = width;
    mount.footerY = undefined;
    try {
      if (
        this.disposed ||
        mount.disposed ||
        this.mount !== mount ||
        this.ctx?.mode !== 'tui' ||
        !this.hasSummary()
      )
        return [];
      const { count, expanded, footerY } = this.layout(mount, width);
      mount.expanded = expanded;
      if (width === 0) return [];
      const theme = this.ctx?.ui.theme ?? mount.theme;
      const lines = [heading(width, this.statusCounts, theme)];
      for (let index = 0; index < count; index++) {
        const last = index === count - 1 && footerY === undefined;
        const prefix =
          paint(theme, 'dim', last ? '└─ ' : '├─ ') +
          paint(theme, 'accent', this.spinner?.frame() ?? '') +
          ' ';
        const snapshot = this.snapshots[index];
        const color = resolveAgentColor(snapshot.color);
        lines.push(agentHeader(snapshot, width, prefix, theme, color));
        const branch = (last ? '   ' : '│  ') + '  └─ ';
        const detail = activity(snapshot);
        const thinkingLabel = 'Thinking...';
        lines.push(
          detail === undefined && theme?.italic
            ? theme.fg('dim', branch) + theme.italic(theme.fg('thinkingText', thinkingLabel))
            : paint(theme, 'dim', branch + (detail ?? thinkingLabel)),
        );
      }
      if (footerY !== undefined) {
        const footer = expanded
          ? 'show less ▴'
          : `+${this.snapshots.length - count} more · show more ▸`;
        const color = this.statusCounts.running > 0 ? 'accent' : 'dim';
        lines.push(paint(theme, 'dim', '└─ ') + paint(theme, color, footer));
      }
      const fitted = lines.map((line) => truncateToWidth(line, width, '…'));
      mount.footerY = footerY;
      mount.renderFailed = false;
      return fitted;
    } catch (error) {
      if (!mount.renderFailed) {
        mount.renderFailed = true;
        // notify() can mutate Pi's component tree. Report only after this frame finishes.
        queueMicrotask(() => {
          if (this.mount === mount && !mount.disposed) this.report(error);
        });
      }
      // A bad getter/theme must not escape into the SDK render loop or poison future frames.
      return [truncateToWidth('/subagents', width, '…')];
    }
  }

  private syncSpinner(): void {
    if (
      !(this.snapshots.length || this.statusCounts.running > 0) ||
      !this.mount?.tui ||
      this.timer === undefined ||
      this.ctx?.mode !== 'tui'
    ) {
      this.stopSpinner();
      return;
    }
    if (this.spinner || this.disposed || this.mount.disposed) return;
    try {
      let spinner: AgentSpinner | undefined;
      // An own property preserves Pi's TUI proxy. Ignore constructor/stale callbacks;
      // animation only requests a redraw and never samples SDK sessions.
      const ui: TUI = Object.create(this.mount.tui, {
        requestRender: {
          value: () => {
            if (spinner && this.spinner === spinner && this.ctx?.mode === 'tui')
              this.requestRender();
          },
        },
      });
      spinner = new AgentSpinner(
        ui,
        (text) => text,
        (text) => text,
        '',
      );
      this.spinner = spinner;
    } catch (error) {
      this.report(error);
    }
  }

  private stopSpinner(): void {
    const spinner = this.spinner;
    this.spinner = undefined;
    try {
      spinner?.stop();
    } catch (error) {
      this.report(error);
    }
  }

  private startTimer(): void {
    if (this.timer !== undefined || this.disposed || this.ctx?.mode !== 'tui') return;
    try {
      const timer = setInterval(() => {
        if (this.timer === timer) this.refresh();
      }, 200);
      this.timer = timer;
      timer.unref?.();
    } catch (error) {
      this.report(error);
    }
  }

  private stopTimer(): void {
    const timer = this.timer;
    this.timer = undefined;
    this.stopSpinner();
    if (timer === undefined) return;
    try {
      clearInterval(timer);
    } catch (error) {
      this.report(error);
    }
  }

  private requestRender(): void {
    try {
      this.mount?.tui?.requestRender?.();
    } catch (error) {
      this.report(error);
    }
  }

  private clearWidget(): void {
    const registered = this.registration !== undefined;
    this.registration = undefined;
    this.stopTimer();
    try {
      this.mount?.component.dispose();
    } catch (error) {
      this.report(error);
    }
    this.mount = undefined;
    if (!registered) return;
    try {
      this.ctx?.ui.setWidget(WIDGET_KEY, undefined);
    } catch (error) {
      this.report(error);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.snapshots = [];
    this.statusCounts = EMPTY_STATUS_COUNTS;
    this.clearWidget();
    this.ctx = undefined;
    this.parentId = undefined;
  }

  private report(error: unknown): void {
    try {
      this.onError(error);
    } catch {} // Diagnostics cannot prevent the caller from shutting down its manager.
  }
}
