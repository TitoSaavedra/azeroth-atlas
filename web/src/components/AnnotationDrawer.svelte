<script lang="ts">
  import type { AnnotationDto } from "../api/annotations";
  import { mapNameKey, t, type MessageKey } from "../i18n/i18n.svelte";
  import type { AnnotationKind, AnnotationToolType } from "../map/annotation-geometry";
  import type { AnnotationDraft } from "../state/annotations.svelte";

  let {
    draft,
    selected,
    saving = false,
    errorKey = null,
    onSaveDraft,
    onCancelDraft,
    onCloseSelected,
    onUpdateSelected,
    onToggleStatus,
    onReply,
    onDelete,
  }: {
    draft: AnnotationDraft | null;
    selected: AnnotationDto | null;
    saving?: boolean;
    errorKey?: MessageKey | null;
    onSaveDraft: (body: string, kind: AnnotationKind | null) => void;
    onCancelDraft: () => void;
    onCloseSelected: () => void;
    onUpdateSelected: (patch: { body: string; kind: AnnotationKind | null }) => Promise<boolean>;
    onToggleStatus: () => void;
    onReply: (body: string) => Promise<boolean>;
    onDelete: () => void;
  } = $props();

  const kinds: ReadonlyArray<{ id: AnnotationKind | "none"; labelKey: MessageKey }> = [
    { id: "none", labelKey: "annotations.kind.none" },
    { id: "bug", labelKey: "annotations.kind.bug" },
    { id: "visual", labelKey: "annotations.kind.visual" },
    { id: "idea", labelKey: "annotations.kind.idea" },
    { id: "question", labelKey: "annotations.kind.question" },
  ];

  let draftBody = $state("");
  let draftKind = $state<AnnotationKind | null>(null);

  let editing = $state(false);
  let editBody = $state("");
  let editKind = $state<AnnotationKind | null>(null);
  let replyBody = $state("");
  let confirmDelete = $state(false);

  $effect(() => {
    if (draft) {
      draftBody = "";
      draftKind = null;
    }
  });

  $effect(() => {
    if (selected) {
      editing = false;
      confirmDelete = false;
      replyBody = "";
      editBody = selected.body;
      editKind = selected.kind;
    }
  });

  function toolLabel(toolType: AnnotationToolType): string {
    return t(`annotations.tool.${toolType}`);
  }

  function kindLabel(kind: AnnotationKind | null): string {
    return kind ? t(`annotations.kind.${kind}`) : t("annotations.kind.none");
  }

  function mapLabel(mapId: number, internalName: string): string {
    const key = mapNameKey(mapId);
    return key ? t(key) : internalName;
  }

  function formatTimestamp(iso: string): string {
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) {
      return iso;
    }
    return new Date(parsed).toLocaleString();
  }

  function handleDraftSubmit(event: SubmitEvent): void {
    event.preventDefault();
    if (draftBody.trim().length === 0 || saving) {
      return;
    }
    onSaveDraft(draftBody, draftKind);
  }

  async function handleEditSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (editBody.trim().length === 0 || saving) {
      return;
    }
    const ok = await onUpdateSelected({ body: editBody.trim(), kind: editKind });
    if (ok) {
      editing = false;
    }
  }

  async function handleReplySubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (replyBody.trim().length === 0 || saving) {
      return;
    }
    const ok = await onReply(replyBody);
    if (ok) {
      replyBody = "";
    }
  }
</script>

{#if draft !== null || selected !== null}
  <aside class="drawer" aria-label={t("annotations.drawer.aria")}>
    {#if draft !== null}
      <header class="drawer-header">
        <div class="title-row">
          <span class="pill tool">{toolLabel(draft.toolType)}</span>
          <h2>{t("annotations.drawer.newTitle")}</h2>
        </div>
        <button type="button" class="icon-btn" onclick={onCancelDraft} aria-label={t("annotations.drawer.close")}>
          ✕
        </button>
      </header>

      <form class="drawer-body" onsubmit={handleDraftSubmit}>
        <div class="field">
          <span class="field-label">{t("annotations.kind.label")}</span>
          <div class="kind-row" role="group" aria-label={t("annotations.kind.label")}>
            {#each kinds as item (item.id)}
              {@const value = item.id === "none" ? null : item.id}
              <button
                type="button"
                class="kind-chip"
                class:active={draftKind === value}
                aria-pressed={draftKind === value}
                onclick={() => (draftKind = value)}
              >
                {t(item.labelKey)}
              </button>
            {/each}
          </div>
        </div>

        <label class="field">
          <span class="field-label">{t("annotations.form.bodyLabel")}</span>
          <textarea
            rows="4"
            bind:value={draftBody}
            placeholder={t("annotations.form.bodyPlaceholder")}
            disabled={saving}
            required
          ></textarea>
        </label>

        {#if errorKey}
          <p class="error-msg" role="alert">{t(errorKey)}</p>
        {/if}

        <div class="actions-row">
          <button type="button" class="btn secondary" onclick={onCancelDraft} disabled={saving}>
            {t("annotations.form.cancel")}
          </button>
          <button
            type="submit"
            class="btn primary"
            disabled={saving || draftBody.trim().length === 0}
          >
            {saving ? t("annotations.form.saving") : t("annotations.form.save")}
          </button>
        </div>
      </form>
    {:else if selected !== null}
      <header class="drawer-header">
        <div class="title-row">
          <span class="pill tool">{toolLabel(selected.toolType)}</span>
          {#if selected.kind}
            <span class="pill kind kind-{selected.kind}">{kindLabel(selected.kind)}</span>
          {/if}
          <span class="pill status status-{selected.status}">
            {t(`annotations.status.${selected.status}`)}
          </span>
        </div>
        <button type="button" class="icon-btn" onclick={onCloseSelected} aria-label={t("annotations.drawer.close")}>
          ✕
        </button>
      </header>

      <div class="drawer-body">
        {#if editing}
          <form class="edit-form" onsubmit={handleEditSubmit}>
            <div class="kind-row" role="group" aria-label={t("annotations.kind.label")}>
              {#each kinds as item (item.id)}
                {@const value = item.id === "none" ? null : item.id}
                <button
                  type="button"
                  class="kind-chip"
                  class:active={editKind === value}
                  aria-pressed={editKind === value}
                  onclick={() => (editKind = value)}
                >
                  {t(item.labelKey)}
                </button>
              {/each}
            </div>
            <textarea rows="3" bind:value={editBody} disabled={saving} required></textarea>
            <div class="actions-row">
              <button
                type="button"
                class="btn secondary"
                onclick={() => {
                  editing = false;
                  editBody = selected.body;
                  editKind = selected.kind;
                }}
                disabled={saving}
              >
                {t("annotations.form.cancel")}
              </button>
              <button
                type="submit"
                class="btn primary"
                disabled={saving || editBody.trim().length === 0}
              >
                {saving ? t("annotations.form.saving") : t("annotations.form.save")}
              </button>
            </div>
          </form>
        {:else}
          <p class="body-text">{selected.body}</p>
          <p class="timestamp">#{selected.id} · {formatTimestamp(selected.createdAt)}</p>
          <div class="actions-row wrap">
            <button type="button" class="btn secondary" onclick={() => (editing = true)} disabled={saving}>
              {t("annotations.actions.edit")}
            </button>
            <button type="button" class="btn primary" onclick={onToggleStatus} disabled={saving}>
              {selected.status === "open"
                ? t("annotations.actions.resolve")
                : t("annotations.actions.reopen")}
            </button>
            {#if confirmDelete}
              <button type="button" class="btn danger" onclick={onDelete} disabled={saving}>
                {t("annotations.actions.confirmDelete")}
              </button>
              <button
                type="button"
                class="btn secondary"
                onclick={() => (confirmDelete = false)}
                disabled={saving}
              >
                {t("annotations.form.cancel")}
              </button>
            {:else}
              <button
                type="button"
                class="btn danger-ghost"
                onclick={() => (confirmDelete = true)}
                disabled={saving}
              >
                {t("annotations.actions.delete")}
              </button>
            {/if}
          </div>
        {/if}

        {#if selected.snapshotUrl}
          <section class="section">
            <h3>{t("annotations.snapshot.title")}</h3>
            <a
              class="snapshot-link"
              href={selected.snapshotUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={t("annotations.snapshot.open")}
            >
              <img src={selected.snapshotUrl} alt={t("annotations.snapshot.title")} loading="lazy" />
              <span>{t("annotations.snapshot.open")} ↗</span>
            </a>
          </section>
        {/if}

        <section class="section">
          <h3>{t("annotations.meta.title")}</h3>
          <dl class="meta-list">
            <dt>{t("annotations.meta.maps")}</dt>
            <dd>
              {#if selected.underneath.maps.length === 0}
                {t("annotations.meta.none")}
              {:else}
                {#each selected.underneath.maps as m, idx (m.id)}
                  <span>
                    {mapLabel(m.id, m.internalName)} [{m.adts.slice(0, 4).join(", ")}{m.adts.length > 4
                      ? ` +${m.adts.length - 4}`
                      : ""}]
                  </span>{idx < selected.underneath.maps.length - 1 ? "; " : ""}
                {/each}
              {/if}
            </dd>

            {#if selected.underneath.chunks.length > 0}
              <dt>{t("annotations.meta.chunks")}</dt>
              <dd>
                {selected.underneath.chunks
                  .slice(0, 6)
                  .map((c) => `${c.adt}(${c.cx},${c.cy})`)
                  .join(", ")}{selected.underneath.chunks.length > 6
                  ? ` +${selected.underneath.chunks.length - 6}`
                  : ""}
              </dd>
            {/if}

            <dt>{t("annotations.meta.z8Tiles")}</dt>
            <dd>
              {#if selected.underneath.z8Tiles.length === 0}
                {t("annotations.meta.none")}
              {:else}
                {selected.underneath.z8Tiles.slice(0, 4).join(", ")}{selected.underneath.z8Tiles.length > 4
                  ? ` (+${selected.underneath.z8Tiles.length - 4})`
                  : ""}
              {/if}
            </dd>
          </dl>
        </section>

        <section class="section">
          <h3>{t("annotations.replies.title", { count: selected.replies.length })}</h3>
          {#if selected.replies.length === 0}
            <p class="muted">{t("annotations.replies.empty")}</p>
          {:else}
            <ul class="replies-list">
              {#each selected.replies as reply (reply.id)}
                <li>
                  <div class="reply-head">
                    <strong>{reply.author}</strong>
                    <span>{formatTimestamp(reply.createdAt)}</span>
                  </div>
                  <p>{reply.body}</p>
                </li>
              {/each}
            </ul>
          {/if}

          <form class="reply-form" onsubmit={handleReplySubmit}>
            <input
              type="text"
              bind:value={replyBody}
              placeholder={t("annotations.replies.placeholder")}
              disabled={saving}
            />
            <button
              type="submit"
              class="btn secondary"
              disabled={saving || replyBody.trim().length === 0}
            >
              {t("annotations.replies.send")}
            </button>
          </form>
        </section>

        {#if errorKey}
          <p class="error-msg" role="alert">{t(errorKey)}</p>
        {/if}
      </div>
    {/if}
  </aside>
{/if}

<style>
  .drawer {
    --gold: #d4a843;
    --gold-soft: rgb(212 168 67 / 0.2);
    --gold-border: rgb(212 168 67 / 0.55);

    position: absolute;
    top: 12px;
    right: 56px;
    z-index: 10;
    width: min(360px, calc(100% - 72px));
    max-height: calc(100% - 24px);
    display: flex;
    flex-direction: column;
    border-radius: var(--radius);
    background: var(--surface-glass);
    border: 1px solid var(--gold-border);
    backdrop-filter: blur(12px);
    box-shadow: 0 12px 32px rgb(0 0 0 / 0.55);
    overflow: hidden;
  }

  .drawer-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
    background: rgb(17 24 33 / 0.72);
  }

  .title-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }

  h2 {
    margin: 0;
    font-size: 0.92rem;
    font-weight: 600;
  }

  h3 {
    margin: 0 0 6px;
    font-size: 0.76rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
  }

  .drawer-body {
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    overflow-y: auto;
  }

  .icon-btn {
    font: inherit;
    font-size: 0.9rem;
    color: var(--text-muted);
    background: transparent;
    border: 1px solid transparent;
    border-radius: calc(var(--radius) - 2px);
    padding: 2px 7px;
    cursor: pointer;
  }

  .icon-btn:hover {
    color: var(--text);
    background: var(--surface-2);
  }

  .pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 0.72rem;
    font-weight: 600;
    border: 1px solid var(--border);
    background: var(--surface-2);
  }

  .pill.tool {
    color: #ffe9b3;
    border-color: var(--gold-border);
    background: var(--gold-soft);
  }

  .pill.kind-bug {
    color: #ffb3b3;
    border-color: rgb(255 107 107 / 0.5);
  }

  .pill.kind-visual {
    color: #ffe29a;
    border-color: rgb(245 184 65 / 0.5);
  }

  .pill.kind-idea {
    color: #b8daff;
    border-color: rgb(95 168 255 / 0.5);
  }

  .pill.kind-question {
    color: #e4c6ff;
    border-color: rgb(192 132 252 / 0.5);
  }

  .pill.status-open {
    color: #ffe9b3;
    border-color: var(--gold-border);
  }

  .pill.status-resolved {
    color: #8ee69c;
    border-color: rgb(63 185 80 / 0.55);
    background: rgb(63 185 80 / 0.16);
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .field-label {
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .kind-row {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .kind-chip {
    font: inherit;
    font-size: 0.75rem;
    color: var(--text-muted);
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 3px 9px;
    cursor: pointer;
  }

  .kind-chip.active {
    color: #fff6dc;
    background: var(--gold-soft);
    border-color: var(--gold);
  }

  textarea,
  input[type="text"] {
    width: 100%;
    font: inherit;
    font-size: 0.85rem;
    color: var(--text);
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: calc(var(--radius) - 2px);
    padding: 7px 9px;
    resize: vertical;
  }

  textarea:focus-visible,
  input[type="text"]:focus-visible,
  button:focus-visible {
    outline: 2px solid var(--gold);
    outline-offset: 2px;
  }

  .actions-row {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }

  .actions-row.wrap {
    justify-content: flex-start;
    flex-wrap: wrap;
  }

  .btn {
    font: inherit;
    font-size: 0.8rem;
    border-radius: calc(var(--radius) - 2px);
    padding: 5px 10px;
    cursor: pointer;
    border: 1px solid var(--border);
  }

  .btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .btn.primary {
    color: #fff6dc;
    background: var(--gold-soft);
    border-color: var(--gold);
  }

  .btn.secondary {
    color: var(--text);
    background: var(--surface-2);
  }

  .btn.danger {
    color: #1c0b0b;
    background: var(--danger);
    border-color: var(--danger);
    font-weight: 600;
  }

  .btn.danger-ghost {
    color: var(--danger);
    background: transparent;
    border-color: rgb(255 138 128 / 0.4);
  }

  .body-text {
    margin: 0;
    white-space: pre-wrap;
    font-size: 0.88rem;
    line-height: 1.45;
  }

  .timestamp {
    margin: 0;
    font-size: 0.74rem;
    color: var(--text-muted);
  }

  .edit-form {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .section {
    border-top: 1px solid var(--border);
    padding-top: 10px;
  }

  .snapshot-link {
    display: flex;
    flex-direction: column;
    gap: 4px;
    text-decoration: none;
    color: var(--accent);
    font-size: 0.76rem;
  }

  .snapshot-link img {
    width: 100%;
    max-height: 150px;
    object-fit: cover;
    border-radius: calc(var(--radius) - 2px);
    border: 1px solid var(--border);
  }

  .meta-list {
    margin: 0;
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 4px 10px;
    font-size: 0.76rem;
  }

  .meta-list dt {
    color: var(--text-muted);
  }

  .meta-list dd {
    margin: 0;
    word-break: break-word;
    font-family: ui-monospace, monospace;
    font-size: 0.73rem;
  }

  .replies-list {
    list-style: none;
    margin: 0 0 8px;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .replies-list li {
    padding: 6px 8px;
    border-radius: calc(var(--radius) - 2px);
    background: var(--surface-2);
    border: 1px solid var(--border);
    font-size: 0.8rem;
  }

  .reply-head {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    font-size: 0.72rem;
    color: var(--text-muted);
    margin-bottom: 2px;
  }

  .replies-list p {
    margin: 0;
    white-space: pre-wrap;
  }

  .reply-form {
    display: flex;
    gap: 6px;
  }

  .muted {
    margin: 0 0 8px;
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .error-msg {
    margin: 0;
    font-size: 0.78rem;
    color: var(--danger);
  }
</style>
