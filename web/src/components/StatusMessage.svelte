<script lang="ts">
  import type { Snippet } from "svelte";

  let { tone = "info", children }: { tone?: "info" | "error"; children: Snippet } = $props();
</script>

<div class="status" class:error={tone === "error"} role={tone === "error" ? "alert" : "status"}>
  {@render children()}
</div>

<style>
  .status {
    margin: auto;
    max-width: 480px;
    padding: 24px;
    text-align: center;
    color: var(--text-muted);
    line-height: 1.5;
  }

  .status.error {
    color: var(--danger);
  }
</style>
