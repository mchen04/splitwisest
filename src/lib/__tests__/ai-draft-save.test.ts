import { describe, expect, it } from "vitest";
import { DraftSaveCoordinator, type DraftSaveHandlers } from "../ai-draft-save";

interface Fields {
  amountCents: number;
}

interface Payload {
  id: number;
  revision: string;
  fields: Fields | null;
}

function payload(amountCents: number, revision: string): Payload {
  return { id: 7, revision, fields: { amountCents } };
}

function handlers(
  save: DraftSaveHandlers<Fields, Payload>["save"],
  overrides: Partial<DraftSaveHandlers<Fields, Payload>> = {}
): DraftSaveHandlers<Fields, Payload> {
  return {
    save,
    idOf: (value) => value.id,
    revisionOf: (value) => value.revision,
    fieldsOf: (value) => value.fields,
    equals: (left, right) => left.amountCents === right.amountCents,
    isConflict: () => false,
    onConflict: () => {},
    onError: () => {},
    onSaved: () => {},
    ...overrides,
  };
}

describe("draft save coordinator", () => {
  it("serializes a blur save and an immediate confirm of the same edit", async () => {
    const calls: { draftId: number; revision: string; fields: Fields }[] = [];
    let finishFirst: (value: Payload) => void = () => {};
    const firstResult = new Promise<Payload>((resolve) => {
      finishFirst = resolve;
    });
    const coordinator = new DraftSaveCoordinator<Fields, Payload>(
      handlers((request) => {
        calls.push(request);
        return calls.length === 1 ? firstResult : Promise.resolve(payload(request.fields.amountCents, "rev-2"));
      })
    );
    coordinator.setCurrent(payload(1000, "rev-1"));
    const blur = coordinator.save({ amountCents: 1301 });
    const confirm = coordinator.save({ amountCents: 1301 });
    finishFirst(payload(1301, "rev-2"));
    expect(await blur).toEqual(payload(1301, "rev-2"));
    expect(await confirm).toEqual(payload(1301, "rev-2"));
    expect(calls).toEqual([{ draftId: 7, revision: "rev-1", fields: { amountCents: 1301 } }]);
  });

  it("skips a save when the fields already match the persisted draft", async () => {
    const calls: { draftId: number; revision: string; fields: Fields }[] = [];
    const coordinator = new DraftSaveCoordinator<Fields, Payload>(
      handlers((request) => {
        calls.push(request);
        return Promise.resolve(payload(request.fields.amountCents, "rev-2"));
      })
    );
    coordinator.setCurrent(payload(1000, "rev-1"));
    expect(await coordinator.save({ amountCents: 1000 })).toEqual(payload(1000, "rev-1"));
    expect(calls).toHaveLength(0);
    expect(await coordinator.save(null)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("uses the revision returned by each queued save", async () => {
    const calls: { draftId: number; revision: string; fields: Fields }[] = [];
    const coordinator = new DraftSaveCoordinator<Fields, Payload>(
      handlers((request) => {
        calls.push(request);
        return Promise.resolve(payload(request.fields.amountCents, `rev-${calls.length + 1}`));
      })
    );
    coordinator.setCurrent(payload(1000, "rev-1"));
    expect(await coordinator.save({ amountCents: 1100 })).toEqual(payload(1100, "rev-2"));
    expect(await coordinator.save({ amountCents: 1200 })).toEqual(payload(1200, "rev-3"));
    expect(calls.map((call) => call.revision)).toEqual(["rev-1", "rev-2"]);
  });

  it("aborts queued saves after a cross-tab conflict until a fresh draft is set", async () => {
    const calls: { draftId: number; revision: string; fields: Fields }[] = [];
    const conflicts: unknown[] = [];
    let failNext = true;
    const coordinator = new DraftSaveCoordinator<Fields, Payload>(
      handlers(
        (request) => {
          calls.push(request);
          if (failNext) {
            failNext = false;
            return Promise.reject(new Error("conflict"));
          }
          return Promise.resolve(payload(request.fields.amountCents, "rev-9"));
        },
        {
          isConflict: (error) => error instanceof Error && error.message === "conflict",
          onConflict: (error) => {
            conflicts.push(error);
          },
        }
      )
    );
    coordinator.setCurrent(payload(1000, "rev-1"));
    const stale = coordinator.save({ amountCents: 1301 });
    const queued = coordinator.save({ amountCents: 1400 });
    expect(await stale).toBeNull();
    expect(await queued).toBeNull();
    expect(calls).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    coordinator.setCurrent(payload(1000, "rev-5"));
    expect(await coordinator.save({ amountCents: 1500 })).toEqual(payload(1500, "rev-9"));
    expect(calls.at(-1)?.revision).toBe("rev-5");
  });

  it("reports a non-conflict failure without breaking later saves", async () => {
    const errors: unknown[] = [];
    const calls: { draftId: number; revision: string; fields: Fields }[] = [];
    let failNext = true;
    const coordinator = new DraftSaveCoordinator<Fields, Payload>(
      handlers(
        (request) => {
          calls.push(request);
          if (failNext) {
            failNext = false;
            return Promise.reject(new Error("network"));
          }
          return Promise.resolve(payload(request.fields.amountCents, "rev-2"));
        },
        { onError: (error) => errors.push(error) }
      )
    );
    coordinator.setCurrent(payload(1000, "rev-1"));
    expect(await coordinator.save({ amountCents: 1301 })).toBeNull();
    expect(errors).toHaveLength(1);
    expect(await coordinator.save({ amountCents: 1301 })).toEqual(payload(1301, "rev-2"));
    expect(calls).toHaveLength(2);
  });

  it("does nothing without a current draft", async () => {
    const calls: unknown[] = [];
    const coordinator = new DraftSaveCoordinator<Fields, Payload>(
      handlers(() => {
        calls.push(1);
        return Promise.resolve(payload(1000, "rev-1"));
      })
    );
    expect(await coordinator.save({ amountCents: 1000 })).toBeNull();
    expect(calls).toHaveLength(0);
  });
});
