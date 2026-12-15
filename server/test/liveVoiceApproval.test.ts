import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { Task, initializeLogger } from '@livekit/agents';
import type { realtime } from '@livekit/agents-plugin-openai';
import { afterEach, expect, it, vi } from 'vitest';
import { createBotService, proposalSchema } from '../src/bots/service.js';
import type { AppContext } from '../src/context.js';
import type { UserRow } from '../src/db/db.js';
import { migrate } from '../src/db/migrate.js';
import { CallerTurns, DecisionGrokModel } from '../src/voice/callerTurns.js';
import { LiveVoiceService } from '../src/voice/service.js';

const wire = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  fork: wire.fork,
}));
vi.mock('livekit-server-sdk', async importOriginal => ({
  ...await importOriginal<typeof import('livekit-server-sdk')>(),
  RoomServiceClient: class {
    async createRoom() {}
    async deleteRoom() {}
  },
}));

initializeLogger({ pretty: false, level: 'silent' });
afterEach(() => vi.restoreAllMocks());

it('records a tool-only Grok approval exactly once through the live voice service', async () => {
  const db = new Database(':memory:');
  migrate(db, fileURLToPath(new URL('../src/db/migrations', import.meta.url)));
  db.prepare("INSERT INTO users(id,email,display_name,role) VALUES(1,'owner@example.test','Owner','owner')").run();
  db.prepare("INSERT INTO conversations(id,assistant_id,user_id,title,provider,native_session_id,visibility) VALUES('bot',1,1,'Pricing','claude','bot','private')").run();
  const user = db.prepare('SELECT * FROM users WHERE id=1').get() as UserRow;
  const bots = createBotService(db);
  bots.register({ user }, 'bot', 'Pricing', true);
  const decision = bots.raise({ user, conversationId: 'bot' }, {
    source_key: 'voice-fixture', proposal_key: 'voice-fixture',
    proposal: proposalSchema.parse({
      question: 'Raise the fixture price to $569.99?', recommendation: 'Raise it to $569.99.',
      consequence: 'In-memory fixture only.', assignee_id: 1, blocked_action: 'Fixture.',
      choices: [
        { id: 'raise', label: 'Raise to $569.99', action: 'approve', answer: '569.99', recommended: true },
        { id: 'keep', label: 'Keep current price', action: 'reject' },
      ],
    }),
  });
  const child = Object.assign(new EventEmitter(), {
    connected: true, exitCode: 0, kill: vi.fn(), send: vi.fn(),
  });
  wire.fork.mockReturnValue(child);
  // Replace only networking. Provider handlers, IPC payloads, permission checks,
  // decision writes and consumption all use the application path.
  vi.spyOn(Task, 'from').mockReturnValue({ cancel: vi.fn(), done: true, result: Promise.resolve() } as unknown as Task<void>);
  const ctx = {
    db, manager: { searchableEvents: async () => [], statusOf: async () => 'idle' },
    doppler: { refresh: async () => {}, get: (name: string) => name === 'LIVEKIT_URL' ? 'wss://test.livekit.cloud' : 'fixture' },
  } as unknown as AppContext;
  const service = new LiveVoiceService(ctx);

  try {
    await service.start(1, { botConversationId: 'bot', decisionId: decision.id, incoming: true });
    const turns = new CallerTurns(message => child.emit('message', message));
    const model = new DecisionGrokModel({ apiKey: 'fixture' }, turns);
    const session = model.session();
    const provider = session as unknown as {
      handleInputAudioBufferSpeechStarted(event: realtime.InputAudioBufferSpeechStartedEvent): void;
      handleConversationItemInputAudioTranscriptionCompleted(event: realtime.ConversationItemInputAudioTranscriptionCompletedEvent): void;
    };
    const start = (item_id: string) => provider.handleInputAudioBufferSpeechStarted({
      type: 'input_audio_buffer.speech_started', event_id: item_id, item_id, audio_start_ms: 0,
    });
    const finalize = (item_id: string, transcript: string, status = 'completed') =>
      provider.handleConversationItemInputAudioTranscriptionCompleted({
        type: 'conversation.item.input_audio_transcription.completed', event_id: item_id,
        item_id, content_index: 0, transcript, status,
      });
    const read = () => bots.view({ user }, bots.read({ user }, decision.id));
    const tool = async (id: string, callerTurn: number, callerQuote: string, version = 1) => {
      child.emit('message', { type: 'tool', id, name: 'answer_choice', callerTurn,
        args: { decisionId: decision.id, version, choiceId: 'raise', text: callerQuote, callerQuote } });
      await vi.waitFor(() => expect(child.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'result', id })));
      return child.send.mock.calls.map(([message]) => message).find(message => message.id === id).result;
    };
    const quote = 'Yes, raise it to the price you are suggesting.';
    start('earlier');
    const stale = turns.turn;
    start('current');
    finalize('earlier', quote);
    finalize('current', 'Yes, raise', 'in_progress');
    expect(await tool('stale', stale, quote)).toHaveProperty('error');
    const approval = tool('approval', turns.turn, quote);
    expect(read().answer).toBeNull();
    finalize('current', 'Yes, raise the price.');
    finalize('current', quote);
    // No assistant audio or text event, so the SDK's delayed final for this item
    // has not fired. The provider completion alone must unblock the approval.
    expect(await approval).toMatchObject({ ok: true, recorded: '569.99' });
    expect(read().answer).toMatchObject({ choice_id: 'raise', answer: '569.99' });
    expect(await tool('duplicate', turns.turn, quote)).toHaveProperty('error');
    expect(db.prepare("SELECT count(*) AS count FROM bot_decision_events WHERE decision_id=? AND kind='answered'").get(decision.id)).toEqual({ count: 1 });
  } finally {
    service.close();
    db.close();
  }
});
