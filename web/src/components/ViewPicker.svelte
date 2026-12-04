<script lang="ts">
  import type { ViewOption } from "./view-option";

  // A segmented control, like the language switcher. It knows nothing about MapLibre: a choice is a callback.
  let {
    label,
    options,
    selected,
    onSelect,
  }: {
    label: string;
    options: readonly ViewOption[];
    selected: string;
    onSelect: (key: string) => void;
  } = $props();
</script>

<div class="picker" role="group" aria-label={label}>
  {#each options as option (option.key)}
    <button
      type="button"
      aria-pressed={selected === option.key}
      class:active={selected === option.key}
      onclick={() => onSelect(option.key)}
    >
      {option.label}
    </button>
  {/each}
</div>

<style>
  .picker {
    display: inline-flex;
    flex-wrap: wrap;
    justify-content: center;
    padding: 2px;
    gap: 2px;
    border-radius: var(--radius);
    background: var(--surface-2);
    border: 1px solid var(--border);
  }

  button {
    font: inherit;
    font-size: 0.85rem;
    color: var(--text-muted);
    background: transparent;
    border: 0;
    border-radius: calc(var(--radius) - 2px);
    padding: 4px 10px;
    cursor: pointer;
  }

  button:hover {
    color: var(--text);
  }

  button.active {
    color: var(--text);
    background: var(--accent-soft);
  }

  button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
</style>
