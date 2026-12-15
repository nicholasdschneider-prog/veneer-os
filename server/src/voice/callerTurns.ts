import { realtime } from '@livekit/agents-plugin-openai';
import { realtime as xai } from '@livekit/agents-plugin-xai';

type TurnMessage =
  | { type: 'caller_turn'; turn: number }
  | { type: 'caller_transcript'; turn: number; text: string | null };

/** Only the provider's current audio item can supply the consent transcript. */
export class CallerTurns {
  private itemId: string | null = null;
  private readonly seen = new Set<string>();
  private sequence = 0;

  constructor(private readonly send: (message: TurnMessage) => void) {}

  get turn() { return this.sequence; }

  begin(itemId: string) {
    if (itemId && itemId === this.itemId) {
      this.send({ type: 'caller_transcript', turn: this.sequence, text: null });
      return;
    }
    if (!itemId || this.seen.has(itemId)) return;
    this.seen.add(itemId);
    this.itemId = itemId;
    this.send({ type: 'caller_turn', turn: ++this.sequence });
  }

  transcript(event: realtime.ConversationItemInputAudioTranscriptionCompletedEvent) {
    if (event.item_id !== this.itemId) return;
    const complete = event.status === undefined || event.status === 'completed';
    this.send({ type: 'caller_transcript', turn: this.sequence, text: complete ? event.transcript : null });
  }
}

export class DecisionOpenAIModel extends realtime.RealtimeModel {
  constructor(options: ConstructorParameters<typeof realtime.RealtimeModel>[0], private readonly turns: CallerTurns) {
    super(options);
  }

  override session() {
    const turns = this.turns;
    return new class extends realtime.RealtimeSession {
      protected override handleInputAudioBufferSpeechStarted(event: realtime.InputAudioBufferSpeechStartedEvent) {
        turns.begin(event.item_id);
        super.handleInputAudioBufferSpeechStarted(event);
      }

      protected override handleConversationItemInputAudioTranscriptionCompleted(event: realtime.ConversationItemInputAudioTranscriptionCompletedEvent) {
        turns.transcript(event);
        super.handleConversationItemInputAudioTranscriptionCompleted(event);
      }
    }(this);
  }
}

export class DecisionGrokModel extends xai.RealtimeModel {
  constructor(options: ConstructorParameters<typeof xai.RealtimeModel>[0], private readonly turns: CallerTurns) {
    super(options);
  }

  override session() {
    const turns = this.turns;
    return new class extends xai.RealtimeSession {
      protected override handleInputAudioBufferSpeechStarted(event: realtime.InputAudioBufferSpeechStartedEvent) {
        turns.begin(event.item_id);
        super.handleInputAudioBufferSpeechStarted(event);
      }

      protected override handleConversationItemInputAudioTranscriptionCompleted(event: realtime.ConversationItemInputAudioTranscriptionCompletedEvent) {
        // The xAI adapter delays the SDK's final event until the agent speaks or
        // another caller turn starts. A tool-only response may do neither.
        turns.transcript(event);
        super.handleConversationItemInputAudioTranscriptionCompleted(event);
      }
    }(this);
  }
}
