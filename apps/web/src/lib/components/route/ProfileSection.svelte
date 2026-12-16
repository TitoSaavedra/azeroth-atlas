<script lang="ts">
  import { Button } from "$lib/components/ui/button/index.js";
  import type { ProfileController } from "$lib/route/profile-controller.svelte";
  import { emptyForm, formFromProfile, type ProfileFormValues } from "$lib/route/profile-form";
  import type { RouteMessageKey } from "$lib/route/route-i18n.svelte";

  let {
    controller,
    selectedProfileId,
    noDefaultError = false,
    tr,
    mapName,
    onSelectProfile,
  }: {
    /** Profile controller (or plain-object fake in server-render tests). */
    controller: ProfileController;
    /** Currently selected profile id from the route store, or `null` for the server default. */
    selectedProfileId: number | null;
    /** `true` when the latest route request failed with `route.profile.none` (`no_default_profile`). */
    noDefaultError?: boolean;
    /** Route catalogue translation function. */
    tr: (key: RouteMessageKey, params?: Readonly<Record<string, string | number>>) => string;
    /** Resolver turning a map id into its localized display name. */
    mapName: (mapId: number) => string;
    /** Called when the user picks a profile in the selector. */
    onSelectProfile: (id: number | null) => void;
  } = $props();

  let editorOpen = $state(false);
  let editingId = $state<number | null>(null);
  let formValues = $state<ProfileFormValues>(emptyForm(false));
  let confirmingDelete = $state(false);

  const activeProfile = $derived(
    (selectedProfileId !== null
      ? controller.profiles.find((profile) => profile.id === selectedProfileId)
      : undefined) ??
      controller.profiles.find((profile) => profile.isDefault) ??
      null,
  );
  const showEmptyState = $derived(
    noDefaultError || (controller.listStatus === "ready" && controller.profiles.length === 0),
  );

  /**
   * Open the editor dialog for creating a new profile. Defaults `isDefault` to `true` when no profile exists yet.
   */
  function openCreate(): void {
    const isFirst = controller.profiles.length === 0;
    const initial = emptyForm(isFirst);
    editingId = null;
    formValues = initial;
    confirmingDelete = false;
    controller.clearProblems();
    editorOpen = true;
    void controller.loadCatalog(initial.faction);
  }

  /**
   * Open the editor dialog for editing the currently active profile.
   */
  function openEdit(): void {
    if (activeProfile === null) {
      return;
    }
    const initial = formFromProfile(activeProfile);
    editingId = activeProfile.id;
    formValues = initial;
    confirmingDelete = false;
    controller.clearProblems();
    editorOpen = true;
    void controller.loadCatalog(initial.faction);
  }

  /**
   * Submit the current form values and close the dialog when the save succeeds.
   */
  async function handleSave(): Promise<void> {
    const saved = await controller.save(formValues, editingId);
    if (saved !== null) {
      editorOpen = false;
    }
  }

  /**
   * Delete the currently active profile after confirmation.
   */
  async function handleConfirmDelete(): Promise<void> {
    if (activeProfile === null) {
      return;
    }
    const deleted = await controller.remove(activeProfile.id);
    if (deleted) {
      confirmingDelete = false;
    }
  }

  /**
   * Handle a `<select>` change, updating the route store selection and warming that faction's catalog.
   *
   * @param rawValue - Option value string (profile id).
   */
  function handleSelectChange(rawValue: string): void {
    confirmingDelete = false;
    const parsed = Number(rawValue);
    if (!Number.isInteger(parsed)) {
      onSelectProfile(null);
      return;
    }
    onSelectProfile(parsed);
    const chosen = controller.profiles.find((profile) => profile.id === parsed);
    if (chosen !== undefined) {
      void controller.ensureCatalog(chosen.faction);
    }
  }
</script>

<section class="flex flex-col gap-2" data-profile-section="true">
  <h3 class="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
    {tr("route.profile.title")}
  </h3>

  {#if showEmptyState}
    <div
      class="flex flex-col gap-2 rounded-md border border-border/70 bg-background/60 p-2.5 text-xs"
      data-profile-empty="true"
    >
      <p class="text-muted-foreground">{tr("route.profile.none")}</p>
      <div>
        <Button type="button" size="sm" onclick={openCreate}>
          {tr("route.profile.create")}
        </Button>
      </div>
    </div>
  {:else}
    <div class="flex flex-col gap-2">
      <div class="flex items-center gap-1.5">
        <label class="sr-only" for="route-profile-select">{tr("route.profile.select")}</label>
        <select
          id="route-profile-select"
          aria-label={tr("route.profile.select")}
          class="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
          value={activeProfile === null ? "" : String(activeProfile.id)}
          onchange={(event) => handleSelectChange(event.currentTarget.value)}
        >
          {#each controller.profiles as profile (profile.id)}
            <option value={String(profile.id)}>
              {profile.isDefault ? `${profile.name} ${tr("route.profile.default")}` : profile.name}
            </option>
          {/each}
        </select>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <Button type="button" variant="outline" size="sm" onclick={openCreate}>
          {tr("route.profile.create")}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={activeProfile === null} onclick={openEdit}>
          {tr("route.profile.edit")}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={activeProfile === null || controller.saving}
          onclick={() => {
            confirmingDelete = true;
          }}
        >
          {tr("route.profile.delete")}
        </Button>
      </div>

      {#if confirmingDelete && activeProfile !== null}
        <div
          class="flex flex-col gap-2 rounded-md border border-destructive/50 bg-destructive/10 p-2 text-xs"
          role="alertdialog"
          aria-label={tr("route.profile.delete")}
        >
          <p class="text-foreground">{tr("route.profile.deleteConfirm", { name: activeProfile.name })}</p>
          <div class="flex items-center gap-1.5">
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={controller.saving}
              onclick={handleConfirmDelete}
            >
              {tr("route.profile.delete")}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onclick={() => {
                confirmingDelete = false;
              }}
            >
              {tr("route.profile.cancel")}
            </Button>
          </div>
        </div>
      {/if}
    </div>
  {/if}

  {#if editorOpen}
    {#await import("./ProfileEditor.svelte") then { default: ProfileEditor }}
      <ProfileEditor
        open={editorOpen}
        {editingId}
        values={formValues}
        {controller}
        {tr}
        {mapName}
        onChange={(next) => {
          formValues = next;
        }}
        onSave={handleSave}
        onCancel={() => {
          editorOpen = false;
        }}
      />
    {/await}
  {/if}
</section>
