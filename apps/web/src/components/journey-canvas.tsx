'use client';

import '@xyflow/react/dist/style.css';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeChange,
  type NodeProps,
} from '@xyflow/react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Flag,
  GitBranch,
  Image as ImageIcon,
  LayoutGrid,
  ListChecks,
  Link2,
  Loader2,
  Mail,
  MessageCircle,
  MessageSquareText,
  Reply,
  Tag,
  UserRound,
  X,
  Zap,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useActionState, useEffect, useMemo, useRef, useState, useTransition } from 'react';
import {
  PALETTE,
  addNode,
  autoLayout,
  connect,
  disconnect,
  nodePorts,
  removeNode,
  type Layout,
} from '@nudgely/core/journey-editor';
import {
  TRIGGER_LABELS,
  TRIGGER_NODE,
  validateDefinition,
  type DefinitionProblem,
  type JourneyDefinition,
  type JourneyNode,
} from '@nudgely/core/journeys';
import type { EditorNodeStats, EditorVersion } from '@nudgely/db';
import type { FormState } from '@/app/actions';
import type { SaveDraftResult } from '@/app/journey-editor-actions';
import { Inspector, stepSummary, typeLabel, type EditorOptions } from './journey-inspector';
import { useBrowserValue } from './pwa';

const ICONS: Record<string, typeof Mail> = {
  send_whatsapp: MessageCircle,
  send_email: Mail,
  send_sms: MessageSquareText,
  send_buttons: ListChecks,
  send_media: ImageIcon,
  wait_delay: Clock,
  wait_until_event: Reply,
  condition: GitBranch,
  update_contact: UserRound,
  commerce_action: Tag,
  webhook_call: Link2,
  exit: Flag,
};
const TONE: Record<string, string> = {
  send_whatsapp: 'bg-[#25d366]/15 text-[#128c7e]',
  send_email: 'bg-info/15 text-info',
  send_sms: 'bg-primary/15 text-primary',
  send_buttons: 'bg-[#25d366]/15 text-[#128c7e]',
  send_media: 'bg-[#25d366]/15 text-[#128c7e]',
  wait_delay: 'bg-warning/15 text-warning',
  wait_until_event: 'bg-warning/15 text-warning',
  condition: 'bg-primary/15 text-primary',
  update_contact: 'bg-primary/10 text-primary',
  commerce_action: 'bg-primary/10 text-primary',
  webhook_call: 'bg-info/15 text-info',
  exit: 'bg-fg-muted/15 text-fg-muted',
};

/** React Flow handle ids cannot be empty: the single "next" port is "next" on the canvas. */
const handleId = (port: string) => port || 'next';
const portOf = (handle: string | null | undefined) => (!handle || handle === 'next' ? '' : handle);

type StepData = {
  node: JourneyNode | null;
  title: string;
  kind: string;
  summary: string;
  ports: Array<{ port: string; label: string; linked: boolean }>;
  problems: string[];
  stats: EditorNodeStats | null;
};
type StepNode = Node<StepData, 'step'>;

function StepCard({ data, selected, id }: NodeProps<StepNode>) {
  const type = data.node?.type ?? 'trigger';
  const Icon = data.node ? (ICONS[type] ?? Zap) : Zap;
  const bad = data.problems.length > 0;
  return (
    <div
      data-testid="canvas-step"
      data-step={id}
      data-problems={data.problems.length}
      className={`w-60 rounded-lg border bg-surface text-left shadow-sm transition ${
        selected
          ? 'border-primary ring-2 ring-primary/40'
          : bad
            ? 'border-danger ring-2 ring-danger/30'
            : 'border-border'
      }`}
    >
      {data.node ? (
        <Handle
          type="target"
          position={Position.Left}
          className="!size-3 !border-2 !border-surface !bg-fg-muted"
        />
      ) : null}
      <div className="flex items-start gap-2 p-3">
        <span
          className={`grid size-8 shrink-0 place-items-center rounded-md ${data.node ? (TONE[type] ?? 'bg-bg') : 'bg-[#075e54] text-white'}`}
        >
          <Icon aria-hidden className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-medium uppercase tracking-wide text-fg-muted">
            {data.kind}
          </p>
          <p className="truncate text-sm font-semibold">{data.title}</p>
          <p className="line-clamp-2 text-xs text-fg-muted">{data.summary}</p>
        </div>
        {bad ? (
          <AlertTriangle
            aria-label={`${data.problems.length} problem${data.problems.length === 1 ? '' : 's'}`}
            className="size-4 shrink-0 text-danger"
          />
        ) : null}
      </div>
      {data.stats && (data.stats.here || data.stats.done || data.stats.failed) ? (
        <p
          className="flex gap-3 border-t border-border px-3 py-1.5 text-[11px] text-fg-muted"
          data-testid="step-stats"
        >
          {data.stats.here ? (
            <span>
              <b className="text-fg">{data.stats.here}</b> here now
            </span>
          ) : null}
          {data.stats.sent ? (
            <span>
              <b className="text-fg">{data.stats.sent}</b> sent
            </span>
          ) : data.stats.done ? (
            <span>
              <b className="text-fg">{data.stats.done}</b> passed
            </span>
          ) : null}
          {data.stats.failed ? (
            <span className="text-danger">
              <b>{data.stats.failed}</b> failed
            </span>
          ) : null}
        </p>
      ) : null}
      {data.ports.length ? (
        <ul className="border-t border-border py-1">
          {data.ports.map((p) => (
            <li
              key={p.port}
              className="relative flex min-h-6 items-center justify-end pr-4 text-[11px] text-fg-muted"
            >
              <span className={p.linked ? '' : 'text-danger'}>{p.label}</span>
              <Handle
                id={handleId(p.port)}
                type="source"
                position={Position.Right}
                className={`!size-3 !border-2 !border-surface ${p.linked ? '!bg-primary' : '!bg-danger'}`}
              />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

const nodeTypes = { step: StepCard };

function timeText(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  });
}

export interface JourneyCanvasProps {
  slug: string;
  journeyId: string;
  name: string;
  status: string;
  version: number;
  baseVersion: number;
  viewing: number | null;
  definition: JourneyDefinition;
  layout: Layout;
  draft: { savedAt: string; by: string | null; stale: boolean } | null;
  problems: DefinitionProblem[];
  stats: Record<string, EditorNodeStats>;
  versions: EditorVersion[];
  options: EditorOptions;
  canEdit: boolean;
  canPublish: boolean;
  /**
   * 113: set during a "view as brand" session on a live journey. The publish button is turned off
   * and this note shows beside it (changes are kept as a draft; the brand's team publishes).
   */
  publishBlockedNote?: string | null;
  /** Set right after a publish (from the address), to say what happened. */
  justPublished: { version: number; live: boolean } | null;
  actions: {
    save: (input: {
      definition: unknown;
      layout: unknown;
      baseVersion: number;
    }) => Promise<SaveDraftResult>;
    publish: (prev: FormState, form: FormData) => Promise<FormState>;
    discard: () => Promise<FormState>;
    restore: (version: number) => Promise<FormState>;
    rename: (name: string) => Promise<FormState>;
  };
}

const sameProblem = (a: DefinitionProblem, b: DefinitionProblem) =>
  a.message === b.message && a.nodeId === b.nodeId;
/** Problems only the server can see (templates, the WhatsApp number): the rest is checked live. */
const serverOnly = (all: DefinitionProblem[], def: JourneyDefinition) => {
  const structural = validateDefinition(JSON.parse(JSON.stringify(def)) as JourneyDefinition);
  return all.filter((p) => !structural.some((s) => sameProblem(s, p)));
};

function Editor(props: JourneyCanvasProps) {
  const router = useRouter();
  const flow = useReactFlow();
  const wide = useBrowserValue(() => window.matchMedia('(min-width: 1024px)').matches, true);
  const readOnly = !props.canEdit || props.viewing != null || !wide;
  const [def, setDef] = useState(props.definition);
  const [layout, setLayout] = useState<Layout>(props.layout);
  const [selected, setSelected] = useState<string>(TRIGGER_NODE);
  const [extra, setExtra] = useState(() => serverOnly(props.problems, props.definition));
  const [save, setSave] = useState<{
    state: 'idle' | 'dirty' | 'saving' | 'saved' | 'error';
    at?: string;
    error?: string;
    conflict?: boolean;
  }>(props.draft ? { state: 'saved', at: props.draft.savedAt } : { state: 'idle' });
  const [hasDraft, setHasDraft] = useState(props.draft != null);
  const [showProblems, setShowProblems] = useState(false);
  const [name, setName] = useState(props.name);
  const [pending, startTransition] = useTransition();
  const first = useRef(true);

  const structural = useMemo(
    () => validateDefinition(JSON.parse(JSON.stringify(def)) as JourneyDefinition),
    [def],
  );
  const problems = useMemo(() => {
    const ids = new Set(def.nodes.map((n) => n.id));
    return [...structural, ...extra.filter((p) => !p.nodeId || ids.has(p.nodeId))];
  }, [structural, extra, def]);

  // Autosave a moment after the last change.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (readOnly) return;
    const t = setTimeout(() => {
      setSave({ state: 'saving' });
      void props.actions.save({ definition: def, layout, baseVersion: props.baseVersion }).then(
        (r) => {
          if (r.ok) {
            setSave({ state: 'saved', at: r.savedAt });
            setHasDraft(r.hasDraft);
            setExtra(serverOnly(r.problems, def));
          } else
            setSave({ state: 'error', error: r.error, ...(r.conflict ? { conflict: true } : {}) });
        },
        () =>
          setSave({
            state: 'error',
            error:
              'Could not save. Check your connection; we will try again with your next change.',
          }),
      );
    }, 900);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [def, layout]);

  const change = (next: JourneyDefinition) => {
    if (readOnly) return;
    setSave((s) => ({ ...s, state: 'dirty' }));
    setDef(next);
  };

  const nodes: StepNode[] = useMemo(() => {
    const linked = new Set(def.edges.map((e) => `${e.from}>${e.port ?? ''}`));
    const byNode = (id: string) => problems.filter((p) => p.nodeId === id).map((p) => p.message);
    const trigger: StepNode = {
      id: TRIGGER_NODE,
      type: 'step',
      position: layout[TRIGGER_NODE] ?? { x: 0, y: 0 },
      deletable: false,
      selected: selected === TRIGGER_NODE,
      data: {
        node: null,
        kind: 'Start',
        title: TRIGGER_LABELS[def.trigger.type] ?? def.trigger.type,
        summary: (def.goals ?? []).length
          ? `Ends early on ${(def.goals ?? []).length} goal${(def.goals ?? []).length === 1 ? '' : 's'}`
          : 'No goal: runs to the end',
        ports: [{ port: '', label: 'First step', linked: linked.has(`${TRIGGER_NODE}>`) }],
        problems: [],
        stats: null,
      },
    };
    return [
      trigger,
      ...def.nodes.map((n): StepNode => ({
        id: n.id,
        type: 'step',
        position: layout[n.id] ?? { x: 0, y: 0 },
        selected: selected === n.id,
        deletable: !readOnly,
        data: {
          node: n,
          kind: typeLabel(n),
          title: n.label || typeLabel(n),
          summary: stepSummary(n, props.options),
          ports: nodePorts(n).map((p) => ({ ...p, linked: linked.has(`${n.id}>${p.port}`) })),
          problems: byNode(n.id),
          stats: props.viewing ? null : (props.stats[n.id] ?? null),
        },
      })),
    ];
  }, [def, layout, selected, problems, props.options, props.stats, props.viewing, readOnly]);

  const edges: Edge[] = useMemo(
    () =>
      def.edges.map((e) => ({
        id: `${e.from}>${e.port ?? ''}>${e.to}`,
        source: e.from,
        sourceHandle: handleId(e.port ?? ''),
        target: e.to,
        deletable: !readOnly,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
        style: { strokeWidth: 2 },
      })),
    [def, readOnly],
  );

  const onNodesChange = (changes: NodeChange<StepNode>[]) => {
    let moved: Layout | null = null;
    for (const ch of changes) {
      if (ch.type === 'position' && ch.position && !readOnly) {
        moved ??= { ...layout };
        moved[ch.id] = { x: Math.round(ch.position.x), y: Math.round(ch.position.y) };
      }
      if (ch.type === 'select' && ch.selected) setSelected(ch.id);
    }
    if (moved) setLayout(moved);
  };

  const onConnect = (c: Connection) => {
    if (!c.source || !c.target) return;
    change(connect(def, c.source, portOf(c.sourceHandle), c.target));
  };

  const add = (type: string) => {
    const r = addNode(def, type);
    const anchor = layout[selected] ?? layout[TRIGGER_NODE] ?? { x: 0, y: 0 };
    const taken = new Set(Object.values(layout).map((p) => `${p.x},${p.y}`));
    let pos = { x: anchor.x + 300, y: anchor.y };
    while (taken.has(`${pos.x},${pos.y}`)) pos = { x: pos.x, y: pos.y + 150 };
    setLayout({ ...layout, [r.id]: pos });
    change(r.def);
    setSelected(r.id);
    requestAnimationFrame(
      () => void flow.fitView({ nodes: [{ id: r.id }], duration: 300, maxZoom: 1 }),
    );
  };

  const remove = (id: string) => {
    if (id === TRIGGER_NODE) return;
    change(removeNode(def, id));
    setSelected(TRIGGER_NODE);
  };

  const [published, publishAction, publishing] = useActionState(props.actions.publish, {});

  const blocking = problems.filter((p) => !extra.includes(p));
  const live = props.status === 'active';
  const canPublishNow =
    props.canPublish &&
    !props.publishBlockedNote &&
    hasDraft &&
    save.state !== 'dirty' &&
    save.state !== 'saving' &&
    !blocking.length &&
    !(live && problems.length) &&
    !props.draft?.stale;

  return (
    <div className="flex h-[calc(100dvh-3.5rem)] flex-col">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-surface px-4 py-2 text-sm">
        <Link
          href={`/w/${props.slug}/journeys/${props.journeyId}`}
          className="text-primary hover:underline"
        >
          ← Journey
        </Link>
        {props.canEdit && !props.viewing ? (
          <>
            <label className="sr-only" htmlFor="journey-name">
              Journey name
            </label>
            <input
              id="journey-name"
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => {
                if (name.trim() && name !== props.name)
                  startTransition(async () => void (await props.actions.rename(name)));
              }}
              className="min-w-0 rounded-md border border-transparent bg-transparent px-2 py-1 font-semibold hover:border-border focus:border-border focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </>
        ) : (
          <span className="font-semibold">{props.name}</span>
        )}
        <span className="text-fg-muted" data-testid="editor-version">
          {props.viewing
            ? `Viewing version ${props.viewing}`
            : `Version ${props.version}${hasDraft ? ' + unpublished changes' : ''}`}
          {live ? ' · On' : ' · Off'}
        </span>
        <span
          className="flex items-center gap-1 text-fg-muted"
          role="status"
          data-testid="save-state"
          data-state={save.state}
        >
          {save.state === 'saving' ? (
            <>
              <Loader2 aria-hidden className="size-4 animate-spin" /> Saving…
            </>
          ) : save.state === 'saved' && save.at ? (
            <>
              <CheckCircle2 aria-hidden className="size-4 text-success" /> Saved {timeText(save.at)}
            </>
          ) : save.state === 'dirty' ? (
            'Unsaved changes'
          ) : save.state === 'error' ? (
            <span className="text-danger">{save.error}</span>
          ) : null}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowProblems((v) => !v)}
            aria-expanded={showProblems}
            data-testid="problems-toggle"
            className={`inline-flex min-h-9 items-center gap-1.5 rounded-md border px-3 ${problems.length ? 'border-danger/40 text-danger' : 'border-border text-success'}`}
          >
            {problems.length ? (
              <AlertTriangle aria-hidden className="size-4" />
            ) : (
              <CheckCircle2 aria-hidden className="size-4" />
            )}
            {problems.length ? `${problems.length} to fix` : 'No problems'}
          </button>
          {!readOnly ? (
            <button
              type="button"
              onClick={() => {
                setLayout(autoLayout(def));
                requestAnimationFrame(
                  () => void flow.fitView({ padding: 0.2, maxZoom: 1, duration: 300 }),
                );
              }}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border px-3 hover:bg-bg"
              data-testid="tidy"
            >
              <LayoutGrid aria-hidden className="size-4" /> Tidy up
            </button>
          ) : null}
          <label className="sr-only" htmlFor="version-pick">
            Version
          </label>
          <select
            id="version-pick"
            value={props.viewing ?? props.version}
            onChange={(e) =>
              router.push(
                `/w/${props.slug}/journeys/${props.journeyId}/edit${Number(e.target.value) === props.version ? '' : `?v=${e.target.value}`}`,
              )
            }
            className="min-h-9 rounded-md border border-border bg-bg px-2"
          >
            {props.versions.map((v) => (
              <option key={v.version} value={v.version}>
                Version {v.version}
                {v.live ? ' (live)' : v.version === props.version ? ' (latest)' : ''}
              </option>
            ))}
          </select>
          {props.canEdit && hasDraft && !props.viewing ? (
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                if (
                  !confirm('Throw away the unpublished changes and go back to the latest version?')
                )
                  return;
                startTransition(async () => {
                  await props.actions.discard();
                  // A fresh address starts the canvas again from the latest version.
                  router.replace(
                    `/w/${props.slug}/journeys/${props.journeyId}/edit?d=${Date.now().toString(36)}`,
                  );
                });
              }}
              className="min-h-9 rounded-md border border-border px-3 hover:bg-bg"
            >
              Discard changes
            </button>
          ) : null}
          {props.canPublish && !props.viewing ? (
            <form action={publishAction} className="flex items-center gap-2">
              <label className="sr-only" htmlFor="publish-note">
                What changed (optional)
              </label>
              <input
                id="publish-note"
                name="note"
                maxLength={200}
                placeholder="What changed (optional)"
                defaultValue={published.values?.note ?? ''}
                className="hidden min-h-9 w-52 rounded-md border border-border bg-bg px-2 xl:block"
              />
              <button
                type="submit"
                disabled={!canPublishNow || publishing}
                className="min-h-9 rounded-md bg-primary px-4 font-semibold text-primary-fg hover:bg-primary-hover disabled:opacity-50"
                data-testid="publish"
              >
                {publishing ? 'Publishing…' : live ? 'Publish live' : 'Publish'}
              </button>
              {props.publishBlockedNote ? (
                <span className="text-xs text-fg-muted" data-testid="view-as-publish-note">
                  {props.publishBlockedNote}
                </span>
              ) : null}
            </form>
          ) : null}
        </div>
      </div>
      {published.error ? (
        <p
          role="alert"
          className="border-b border-danger/30 bg-danger/10 px-4 py-2 text-sm text-danger"
        >
          {published.error}
        </p>
      ) : null}
      {props.justPublished && props.justPublished.version === props.version && !hasDraft ? (
        <p
          role="status"
          className="border-b border-success/30 bg-success/10 px-4 py-2 text-sm text-success"
          data-testid="published"
        >
          {props.justPublished.live
            ? `Version ${props.version} is live. People already in the journey finish on the version they started on.`
            : `Saved as version ${props.version}. Turn the journey on when you are ready.`}
        </p>
      ) : null}
      {props.draft?.stale ? (
        <p role="alert" className="border-b border-warning/30 bg-warning/10 px-4 py-2 text-sm">
          These changes were started on an older version, and version {props.version} has been
          published since. Discard them to edit the latest version.
        </p>
      ) : null}
      {save.conflict ? (
        <p role="alert" className="border-b border-warning/30 bg-warning/10 px-4 py-2 text-sm">
          {save.error}{' '}
          <button
            type="button"
            onClick={() => router.refresh()}
            className="font-medium text-primary hover:underline"
          >
            Reload
          </button>
        </p>
      ) : null}
      {props.viewing ? (
        <p
          className="flex flex-wrap items-center gap-3 border-b border-info/30 bg-info/10 px-4 py-2 text-sm"
          data-testid="viewing-banner"
        >
          You are looking at version {props.viewing}. It cannot be changed.
          {props.canEdit ? (
            <button
              type="button"
              disabled={pending}
              onClick={() =>
                startTransition(async () => void (await props.actions.restore(props.viewing!)))
              }
              className="font-medium text-primary hover:underline"
            >
              Bring this version back as a draft
            </button>
          ) : null}
          <Link
            href={`/w/${props.slug}/journeys/${props.journeyId}/edit`}
            className="text-primary hover:underline"
          >
            Back to the latest
          </Link>
        </p>
      ) : !wide ? (
        <p className="border-b border-border bg-bg px-4 py-2 text-sm text-fg-muted">
          On a phone you can look at the journey. Open it on a computer to change it.
        </p>
      ) : live && hasDraft ? (
        <p className="border-b border-border bg-bg px-4 py-2 text-xs text-fg-muted">
          This journey is on. Your changes go live when you publish; people already in it finish on
          the version they started on.
        </p>
      ) : null}

      <div className="flex min-h-0 flex-1">
        {!readOnly ? (
          <aside
            aria-label="Add a step"
            className="w-56 shrink-0 overflow-y-auto border-r border-border bg-surface p-3"
            data-testid="palette"
          >
            <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-fg-muted">
              Add a step
            </h2>
            <ul className="space-y-1">
              {PALETTE.map((p) => {
                const Icon = ICONS[p.type] ?? Zap;
                return (
                  <li key={p.type}>
                    <button
                      type="button"
                      onClick={() => add(p.type)}
                      className="flex w-full items-start gap-2 rounded-md p-2 text-left hover:bg-bg"
                      aria-label={`Add ${p.label}`}
                    >
                      <span
                        className={`grid size-7 shrink-0 place-items-center rounded ${TONE[p.type]}`}
                      >
                        <Icon aria-hidden className="size-4" />
                      </span>
                      <span>
                        <span className="block text-sm font-medium">{p.label}</span>
                        <span className="block text-xs text-fg-muted">{p.hint}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <p className="mt-4 text-xs text-fg-muted">
              Drag from a dot on the right of a step to the step that comes next. Select a path or
              step and press Delete to remove it.
            </p>
          </aside>
        ) : null}

        <div className="relative min-w-0 flex-1" data-testid="canvas">
          <ReactFlow<StepNode, Edge>
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onConnect={onConnect}
            onEdgesDelete={(gone) => {
              let next = def;
              for (const e of gone) next = disconnect(next, e.source, portOf(e.sourceHandle));
              change(next);
            }}
            onNodesDelete={(gone) => {
              let next = def;
              for (const n of gone) if (n.id !== TRIGGER_NODE) next = removeNode(next, n.id);
              change(next);
              setSelected(TRIGGER_NODE);
            }}
            onPaneClick={() => setSelected(TRIGGER_NODE)}
            nodesDraggable={!readOnly}
            nodesConnectable={!readOnly}
            elementsSelectable
            deleteKeyCode={readOnly ? null : ['Delete', 'Backspace']}
            fitView
            fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
            minZoom={0.2}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={20} />
            <Controls showInteractive={false} />
          </ReactFlow>
          {showProblems ? (
            <div
              className="absolute top-3 left-3 z-10 max-h-[60%] w-[min(28rem,calc(100%-1.5rem))] overflow-y-auto rounded-lg border border-border bg-surface p-3 shadow-lg"
              data-testid="problems"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">
                  {problems.length ? 'Fix before publishing' : 'Everything checks out'}
                </h2>
                <button
                  type="button"
                  onClick={() => setShowProblems(false)}
                  aria-label="Close the list"
                  className="grid size-7 place-items-center rounded hover:bg-bg"
                >
                  <X aria-hidden className="size-4" />
                </button>
              </div>
              {problems.length ? (
                <ul className="space-y-1 text-sm">
                  {problems.map((p, i) => (
                    <li key={i} className="flex items-start gap-2">
                      <AlertTriangle
                        aria-hidden
                        className={`mt-0.5 size-4 shrink-0 ${extra.includes(p) ? 'text-warning' : 'text-danger'}`}
                      />
                      <span className="flex-1">
                        {p.message}
                        {extra.includes(p) ? (
                          <span className="block text-xs text-fg-muted">
                            Needed before the journey can be on.
                          </span>
                        ) : null}
                      </span>
                      {p.nodeId ? (
                        <button
                          type="button"
                          onClick={() => {
                            setSelected(p.nodeId!);
                            void flow.fitView({
                              nodes: [{ id: p.nodeId! }],
                              duration: 300,
                              maxZoom: 1,
                            });
                          }}
                          className="text-primary hover:underline"
                        >
                          Show
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-fg-muted">
                  The journey is complete and ready to publish.
                </p>
              )}
            </div>
          ) : null}
        </div>

        {wide ? (
          <aside
            aria-label="Step settings"
            className="w-80 shrink-0 overflow-y-auto border-l border-border bg-surface p-4"
          >
            <Inspector
              key={selected}
              def={def}
              nodeId={selected}
              onChange={change}
              onDelete={remove}
              options={props.options}
              readOnly={readOnly}
            />
          </aside>
        ) : null}
      </div>
    </div>
  );
}

export function JourneyCanvas(props: JourneyCanvasProps) {
  return (
    <ReactFlowProvider>
      <Editor {...props} />
    </ReactFlowProvider>
  );
}
