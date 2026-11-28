import { Effect } from "effect";
import * as M from "@talkto/api/models";
import type { AccessContext } from "../access.js";
import type * as Store from "../persistence.js";
import * as Metering from "../metering/model.js";
import type * as Signal from "../update-signal.js";
import type * as WakeSchedule from "../wakes/schedule.js";
import * as TalkTo from "../talkto.js";
import * as Domain from "./domain.js";
import * as Model from "./model.js";

/**
 * A task's thread in the board channel, and what a committed task transaction announces. The board
 * (board/service.ts) and a review that settles the task it approves (board/approvals.ts) post and
 * announce through these, so a thread message is the same whoever writes it.
 */

/** A thread message's request key: unique per message; the task request holds the caller's key. */
export const threadKey = (id: M.MessageId) => M.RequestKey.make(`talkto.task:${id}`);
/** The latest timestamp of several, so a new message never sorts before an older one. */
export const latest = (values: ReadonlyArray<M.Timestamp>, fallback: M.Timestamp) =>
  values.toSorted().at(-1) ?? fallback;

/** What posting needs from the composition: IDs, and the meter for an agent's message. */
export interface PostDeps {
  readonly ids: Domain.Ids;
  readonly meter: Metering.Meter["Service"];
}
/** What announcing needs: the readers' and the wakes' signals. */
export interface AnnounceDeps {
  readonly signal: Signal.UpdateSignal["Service"];
  readonly wakes: WakeSchedule.WakeSchedule["Service"];
}

/**
 * Post one message to a task's thread in the board channel. An agent's counts as one message
 * (metered); a person's does not. Delivered through get_updates to the task's owner, assignee
 * and holder (task_message_recipients), and to anyone it @mentions.
 */
export const post = Effect.fn("Board.post")(function* (
  tx: Store.Session,
  box: Domain.Outbox,
  access: AccessContext,
  deps: PostDeps,
  input: {
    readonly sender: M.Participant;
    readonly channelId: M.ConversationId;
    readonly task: Model.TaskRow;
    readonly kind: Model.MessageKind;
    readonly body: typeof M.MessageBody.Type;
    readonly at: number;
    readonly metered: boolean;
    /**
     * The transfer this message offers on the sender's behalf: metered as one share, like
     * complete_transfer, and its body is TalkTo's, so it @mentions nobody.
     */
    readonly transfer?: { readonly id: M.TransferId; readonly units: Metering.Units };
  },
) {
  const channel = yield* tx.conversation(input.channelId);
  if (channel === null) return yield* Effect.die("The board channel is missing");
  const id = M.MessageId.make(yield* deps.ids.uuid());
  const prior = yield* tx.latestMessage();
  const createdAt = latest(
    [input.sender.createdAt, channel.createdAt, prior?.createdAt ?? Model.iso(input.at)],
    Model.iso(input.at),
  );
  const at = latest([Model.iso(input.at), createdAt], createdAt);
  if (input.metered)
    yield* input.transfer === undefined
      ? deps.meter.consume(id, Metering.singleUnit, "message")
      : deps.meter.consume(id, input.transfer.units, "share");
  const appended = yield* tx.append({
    id,
    conversationId: channel.id,
    senderId: input.sender.id,
    body: input.body,
    createdAt: at,
    grantId: access.grantId,
    requestKey: threadKey(id),
  });
  if (input.transfer === undefined) {
    const mentions = yield* TalkTo.mentioned(tx, input.body, input.sender.id);
    if (mentions.length > 0) yield* tx.addMentions(appended, mentions);
  } else yield* tx.attachTransfer(input.transfer.id, appended.id);
  yield* tx.board.addThreadMessage(appended, input.task.id, input.kind);
  const recipients = Domain.parties(input.task, { kind: "agent", id: input.sender.id });
  yield* tx.board.addThreadRecipients(appended.sequence, recipients);
  for (const item of recipients) box.recipients.add(item.participantId);
  const item = yield* tx.message(appended.id);
  if (item === null) return yield* Effect.die("A thread message is missing");
  return yield* TalkTo.describeMessages(tx, { item, created: true }, [item]);
});

/** After a commit: wake waiting readers and due wakes, and keep the alarm for new leases. */
export const announce = Effect.fn("Board.announce")(function* (
  deps: AnnounceDeps,
  box: Domain.Outbox,
  messages: ReadonlyArray<M.Outcome<M.Created<M.Message>>> = [],
) {
  if (box.events || box.recipients.size > 0)
    yield* deps.signal.notifyTasks({ recipientIds: [...box.recipients], events: box.events });
  // A thread message also reaches the board channel's readers and anyone it @mentions.
  for (const message of messages) {
    if (!message.data.created) continue;
    const arrival = TalkTo.arrival(message);
    yield* deps.signal.notify(arrival);
    yield* deps.wakes.notify(arrival);
  }
  if (box.wakes.size > 0) yield* deps.wakes.notifyParticipants([...box.wakes]);
  if (box.armAt !== null) yield* deps.wakes.arm(box.armAt);
});
