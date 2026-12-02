let dirty = false

/** Tracks unsaved hosts edits for the window close guard. */
export function setHostsDirty(value: boolean): void {
  dirty = value
}

export function hostsDirty(): boolean {
  return dirty
}
