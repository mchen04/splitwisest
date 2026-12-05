export interface DraftSaveRequest<TFields> {
  draftId: number;
  revision: string;
  fields: TFields;
}

export interface DraftSaveHandlers<TFields, TPayload> {
  save: (request: DraftSaveRequest<TFields>) => Promise<TPayload>;
  idOf: (payload: TPayload) => number;
  revisionOf: (payload: TPayload) => string;
  fieldsOf: (payload: TPayload) => TFields | null;
  equals: (left: TFields, right: TFields) => boolean;
  isConflict: (error: unknown) => boolean;
  onConflict: (error: unknown) => Promise<void> | void;
  onError: (error: unknown) => void;
  onSaved: (payload: TPayload) => void;
}

export class DraftSaveCoordinator<TFields, TPayload> {
  private current: TPayload | null = null;
  private chain: Promise<TPayload | null> = Promise.resolve(null);
  private generation = 0;

  constructor(private readonly handlers: DraftSaveHandlers<TFields, TPayload>) {}

  setCurrent(payload: TPayload | null): void {
    this.current = payload;
  }

  getCurrent(): TPayload | null {
    return this.current;
  }

  save(fields: TFields | null): Promise<TPayload | null> {
    if (fields === null) return Promise.resolve(null);
    const generation = this.generation;
    const task = this.chain.then(() => this.run(fields, generation));
    this.chain = task.then(() => null, () => null);
    return task;
  }

  private async run(fields: TFields, generation: number): Promise<TPayload | null> {
    if (generation !== this.generation) return null;
    const current = this.current;
    if (!current) return null;
    const currentFields = this.handlers.fieldsOf(current);
    if (currentFields !== null && this.handlers.equals(fields, currentFields)) return current;
    try {
      const saved = await this.handlers.save({
        draftId: this.handlers.idOf(current),
        revision: this.handlers.revisionOf(current),
        fields,
      });
      this.current = saved;
      this.handlers.onSaved(saved);
      return saved;
    } catch (error) {
      if (this.handlers.isConflict(error)) {
        this.generation += 1;
        try {
          await this.handlers.onConflict(error);
        } catch {
          this.handlers.onError(error);
        }
        return null;
      }
      this.handlers.onError(error);
      return null;
    }
  }
}
