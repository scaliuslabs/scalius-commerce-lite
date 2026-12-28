interface RoleDraft {
  name: string;
  permissions: readonly string[];
}

/**
 * What saving a role sends: a new name alone, and the permissions only when
 * one was ticked or unticked here, as a change to the ones the role has now
 * (`readPermissions`). So a save gives back nothing a colleague took away
 * since the page opened; the API refuses it when they moved again meanwhile.
 */
export async function roleSaveBody(saved: RoleDraft, draft: RoleDraft, readPermissions: () => Promise<readonly string[]>) {
  const displayName = draft.name.trim();
  const added = draft.permissions.filter((name) => !saved.permissions.includes(name));
  const removed = saved.permissions.filter((name) => !draft.permissions.includes(name));
  const now = added.length + removed.length > 0 ? await readPermissions() : null;
  return {
    ...(displayName === saved.name ? {} : { displayName }),
    ...(now === null ? {} : {
      permissions: [...new Set([...now, ...added])].filter((name) => !removed.includes(name)).sort(),
      expectedPermissions: [...now],
    }),
  };
}
