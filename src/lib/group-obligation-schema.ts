import { z } from "zod";
import { groupWeightUnits } from "./group-obligation-math";
import { VersionToken } from "./versions";

const Side = z.object({
  method: z.enum(["equal", "exact", "percentage", "shares"]),
  participants: z.array(z.object({
    userId: z.number().int().positive(),
    value: z.number().finite().min(0).optional(),
  })).min(1, "Select at least one person"),
}).superRefine((side, ctx) => {
  if (side.method === "equal") return;
  side.participants.forEach((participant, index) => {
    if (participant.value === undefined) ctx.addIssue({
      code: "custom", path: ["participants", index, "value"], message: "Enter a value for each selected person",
    });
    if ((side.method === "percentage" || side.method === "shares") &&
      participant.value !== undefined && groupWeightUnits(participant.value) === null) ctx.addIssue({
      code: "custom", path: ["participants", index, "value"], message: "Use at most 7 decimal places",
    });
  });
});

export const GroupObligationBody = z.object({
  title: z.string().trim().min(1, "Description is required").max(120),
  amountCents: z.number().int().positive("Total must be positive").max(100_000_000_000),
  owes: Side,
  receives: Side,
  expectedUpdatedAt: VersionToken.optional(),
  expectedBalances: z.array(z.tuple([z.number().int().positive(), z.number().int()])).optional(),
});

export const GroupObligationCreateBody = GroupObligationBody.extend({
  clientRequestId: z.uuid(),
});

export type GroupObligationInput = z.infer<typeof GroupObligationBody>;
export type GroupObligationCreateInput = z.infer<typeof GroupObligationCreateBody>;
