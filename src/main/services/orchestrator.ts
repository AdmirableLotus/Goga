import { MarketsService } from './markets'
import { isTradingScheduleRequest, parseTradingCommand, proposalSymbol, tradingScheduleReply } from './trading/command'
import { PLACE_IT, parseIntentApproval } from './trading/intentCommands'
import { alpacaKeys } from './trading/desk'
import { parseFolderReview } from './fileCommand'
import { parseOpenObserve, gatherOpenWindow, findDocument, findRecentDocument, focusWindowExact, type OpenObserveCommand } from './openWindowObserve'
import { queryVision } from '../tools/vision'
import { backgroundChat } from './backgroundChat'
import type { ChatMessage, Action, AgentState } from '../../shared/types'
import { ActionStore } from './actionStore'
import { LogService } from './logs'
import { BrainService } from './brain'
import { BOOK_STUDY_REQUEST, LibraryService, studyReport } from './library'
import { OllamaClient } from './ollamaClient'
import { BRAIN_LOAD_WAIT_MS, LocalLlamaService } from './localLlama'
import { SettingsService } from './settings'
import { AgentLoop } from './agentLoop'
import { ToolRegistry } from '../tools/registry'
import { nanoid } from '../utils/nanoid'
import { buildMediaRequest } from './mediaRequest'
import { DesktopAdapter } from '../adapters/desktop'
import { getMainWindow } from '../index'

import { chatHonestyNote, enforceHonestReply, parseRoute, routeQuestion } from './replyHonesty'
import { looksLikeAgentTask, isImperativeRequest, isConversationalQuestion, APPROVE_REPLY, DENY_REPLY, isVagueOpenWebsite, CONFIRM_TRIGGERS, isReadOnlyObservationRequest, isConfirmation, isActionProposal, startsWithAgreement, planNeedsComputer, SLEEP_REQUEST, isCompoundQuestion } from './agentRouting'
import { isPlanWithoutAction, namesATarget } from './agentStepGuards'
import { LONG_TEXT_CHARS, NotesStore, asNotes, fitHistory, takeNotes, rewriteRequest, rewriteInParts } from './longText'
import { app } from 'electron'
import path from 'path'
import { plannerDiagnostic } from './plannerDiagnostics'
import { observeScreen, type ObservationMessages } from './screenObservation'
import { gogaIdentity } from './persona'
import { FactLearner } from './factLearning'
import { ROUTINE_QUESTION } from './routine'
import { autoTradingSummary, routineSummary, sleepNow } from '../sleepMode'
import { GAP_QUESTION, gapFromChat, gapJournal } from './gapJournal'
import { SELF_CODE_QUESTION, codeContext } from './selfCode'
import { sourceRoot } from '../tools/self'
import { Workshop, IMPROVE_REQUEST, MERGE_REPLY, DISCARD_REPLY, RESTART_REPLY, gapNumber, diffForChat, isWorkshopCommand, isVagueImproveRequest, safetyFilesTouched } from './selfImprove'
import { groupGaps } from './gapJournal'
import { messageOwnerOnPhone } from './telegram'
import { deviceAlertReply } from './deviceReplies'
import { STUDY_QUESTION, bookStudy, matchSkills, skillsForPrompt } from './bookStudy'
import { downloadDocument, findDocumentLink, isLearnFromLink } from './webLibrary'
import { isLearnFromVideo, extractMediaPath, transcribeMedia, progressText, isLearnFromVideoFolder, extractFolderPath, collectMedia, readVisuals, isVideoFile } from './mediaStudy'
import { isLearnFromWeb, isWebSearch, isWebRecall, extractTopic, formatFindings, webLearn } from './webLearning'
import { quiz, QUIZ_REQUEST, QUIZ_AGAIN, QUIZ_HISTORY, extractQuizTopic, formatExercise, formatReview, type Exercise } from './quiz'
import fs from 'fs'
import { SCHEDULE_LIST, SCHEDULE_STOP_ALL, SCHEDULE_TASK_COMMAND, describeSchedule, parseSchedule, scheduler } from './scheduler'
import { looksLikeBigTask, parseJobCommand, questionMessage } from './jobs/routing'
import { securityRunRequest, securityToolQuestion, securityUnnamedRunRequest, unnamedRunRefusal } from './security/toolboxVerdicts'
import { findTool } from './security/toolboxQuery'
import { classifyRunRequest, refusalFor, VERDICT_LABEL } from './security/toolboxVerdicts'
import {
  parseScopeQuestion, parseLocalReview, looksLikeLocalReview, parseVenueCommand, parseMarketsCommand, parseAiTraderCommand,
  parseBusinessPrepare, parseMonitorCommand, parseEvolutionDecision, parseDeveloperCommand,
  parseLocalRootCommand, parseStoreQuestion, parseBraveCommand,
  parseCoPilotBountyCommand, parseBountyApproval, parseAuthenticatedHuntCommand, parseHuntWriteUpCommand, parseHackerOneHuntCommand,
  parseGrantCommand,
} from './chatRoutes'
import { findWordPressCopies, rememberedRoot, rememberRoot } from './localTarget'
import { XSS_REQUEST, decideXssRoute, excludesWordPress } from './lab/xssRoute'
import { approveAndRun, accountFromPage, candidatesFromProgram, declineAction, originOf, programScopeResolver, startCoPilotRun, type BountyAction } from './browser/bountyRun'
import { braveCantinaSession, detectCantinaSignedIn } from './browser/braveSession'
import { activeProgram, listPrograms, pendingGrants } from './security/store'
import { authenticatedReconPlan, authorizationChecks, type HuntAction, type HuntDriver, type HuntOutcome } from './browser/authHunt'
import { composeHunt, declineHuntAction, freshGhostId, runApprovedCheck } from './browser/authHuntRun'
import { buildWriteUp, spokenSummary } from './browser/huntReport'
import { clientTrustChecks, idorTestability, type ClientCheck, type CookieFacts } from './browser/clientTrust'
import { chooseProgramTab, noProgramTabMessage, openableAssetFor, programHostPatterns } from './browser/programTabs'
import { eligibleHosts, planProgramHunt, resolveProgramme, widestProgramme, type ProgramCheck } from './browser/programHunt'
import { composeProgramChecks, declineProgramCheck, runApprovedProgramCheck, type ProgramOutcome } from './browser/programHuntRun'
import type { StackObservation } from './browser/stackClasses'

// A scheduled task's run is sent as a chat message whose id starts with this.
export const SCHEDULED_ID_PREFIX = 'sched-'
const isScheduledMessage = (m: ChatMessage) => m.id.startsWith(SCHEDULED_ID_PREFIX)
const TRADING_SCHEDULE_TOPIC = /\b(alpaca|account|portfolio|positions|trades?|balance)\b/i
let lastUserMessageAt = 0
/** How long since the user last sent a message (scheduled runs wait while they're chatting). */
export function msSinceUserMessage(): number { return Date.now() - lastUserMessageAt }

export class OrchestratorService {
  private store    = ActionStore.getInstance()
  private log      = LogService.getInstance()
  private brain    = BrainService.getInstance()
  private library  = LibraryService.getInstance()
  private ollama   = new OllamaClient()
  private llama    = LocalLlamaService.getInstance()
  private desktop  = new DesktopAdapter()
  private agent    = AgentLoop.getInstance()
  private registry = ToolRegistry.getInstance()
  // The last trade plan shown, so "place it" PREPARES exactly that order as an intent — it
  // never sends. Nothing reaches Alpaca until the user approves that exact intent.
  private pendingPlan: { symbol: string; side: 'buy' | 'sell'; stop: number; target: number; qty: number } | null = null
  // The practice question just served, so the next message is graded as its answer (see quiz.ts).
  private pendingExercise: Exercise | null = null
  private workshopInstance: Workshop | null = null
  // The co-pilot bounty action waiting for the user's words, so "approve" names this exact one.
  private pendingBounty: BountyAction | null = null
  // The authenticated-hunt checks waiting for the user's words, and what has run so far.
  private pendingHunt: HuntAction[] = []
  private huntOutcomes: HuntOutcome[] = []
  private huntAccount: string | null = null
  /** Classes this run deliberately did not exercise, with the reason, so the report names them. */
  private huntNotRun: { what: string; why: string }[] = []
  /** The HackerOne programme checks waiting for the user's words, and what has run so far. */
  private pendingProgramChecks: ProgramCheck[] = []
  private programOutcomes: ProgramOutcome[] = []
  private programRunName: string | null = null
  // Notes on long documents the user pasted, so they fit the brain's context (see longText.ts).
  private notes = new NotesStore((() => { try { return path.join(app.getPath('userData'), 'document-notes.json') } catch { return undefined } })())
  // Learns lasting facts about the user from what they say, after each reply (never blocks it).
  private factLearner = new FactLearner({
    // Background work: skipped when the brain is busy rather than delaying a reply.
    chat: messages => backgroundChat(messages),
    knownFacts: message => this.brain.findRelevantFacts(message, 8),
    addFact: (content, category) => this.brain.addFact(content, category),
    userName: () => SettingsService.getInstance().get().userName,
    log: this.log,
  })

  async process(userMessage: ChatMessage, onToken?: (token: string) => void, onTaskComplete?: (result: { status: 'success' | 'cancelled' | 'error'; reply: string; state: AgentState; error?: string }) => void, signal?: AbortSignal): Promise<ChatMessage> {
    this.log.info(`Processing: ${userMessage.content.slice(0, 80)}`)
    if (!isScheduledMessage(userMessage)) lastUserMessageAt = Date.now()
    // Retain text context without persisting large media payloads in electron-store.
    this.brain.addMessage(userMessage.attachments?.length
      ? { ...userMessage, attachments: undefined, content: `${userMessage.content}\n[Attached media: ${userMessage.attachments.map(a => a.name).join(', ')}]` }
      : userMessage)

    if (/^\/markets(?:\s|$)/i.test(userMessage.content.trim()) && !userMessage.attachments?.length) {
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: MarketsService.getInstance().report(), timestamp: Date.now() }
      this.brain.addMessage(reply)
      onToken?.(reply.content)
      return reply
    }

    // An action is waiting for approval: answer it from chat, or say what is waiting.
    const waiting = this.agent.getState().pendingApproval
    if (waiting && !userMessage.attachments?.length) {
      const said = userMessage.content.trim()
      const approved = APPROVE_REPLY.test(said) ? true : DENY_REPLY.test(said) ? false : null
      const answered = approved === null ? null : this.agent.answerPendingApproval(approved)
      const content = answered
        ? `${approved ? 'Approved' : 'Denied'}: ${answered.tool}.${approved ? ' Continuing.' : " I'll stop that step."}`
        : `I'm waiting for your approval to run ${waiting.tool} (${waiting.label}). Say "approve" or "deny", or use the buttons above the chat.`
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content, timestamp: Date.now() }
      this.brain.addMessage(reply)
      onToken?.(content)
      return reply
    }

    if (userMessage.attachments?.length) {
      let content: string
      try {
        if (!await this.ollama.isAvailable()) throw new Error('Ollama is not running. Start Ollama and install a vision model, then set its name in Settings.')
        const request = buildMediaRequest(userMessage.content, userMessage.attachments, this.brain.getHistory())
        content = await this.ollama.chatWith(SettingsService.getInstance().get().visionModelName || 'qwen3-vl:4b', request.messages, onToken, signal, request.options)
      } catch (error) {
        content = `I could not analyze the attachments. ${error instanceof Error ? error.message : String(error)} Check the vision model in Settings.`
      }
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content, timestamp: Date.now() }
      this.brain.addMessage(reply)
      return reply
    }

    const content = userMessage.content.trim()

    // "What's the verdict for subfinder?" — answered from the catalog, so the verdict the user
    // reads is the one the Toolbox holds, not a model's recollection of it. A question that
    // names a technique instead of a tool ("is port scanning allowed?") is answered from the
    // tools that technique belongs to.
    const toolQuestion = userMessage.attachments?.length ? null : securityToolQuestion(content)
    if (toolQuestion) {
      const asked = (toolQuestion.tools ?? [toolQuestion.tool]).map(id => findTool(id)).filter((t): t is NonNullable<typeof t> => !!t)
      if (asked.length) {
        plannerDiagnostic('routing.decision', { task: content, route: 'security-reference', agentTask: false })
        const reply: ChatMessage = {
          id: nanoid(), role: 'assistant',
          content: [
            ...asked.map(tool => [
              `${tool.name} — ${VERDICT_LABEL[tool.verdict]}`,
              tool.what,
              '',
              `Why: ${tool.verdictReason}`,
              '',
              `Useful on a bounty: ${tool.usefulPart}`,
              `Gets the account banned or the person arrested: ${tool.bannedPart}`,
              `Needs: ${tool.needs.join(', ')}`,
              '',
              `Docs (the tool's own): ${tool.docs.map(d => `${d.title} — ${d.url}`).join('; ')}`,
              `Commands: ${tool.sections.reduce((n, s) => n + s.commands.length, 0)} transcribed from your sheet ${tool.sheet}. Ask for the commands and I'll read them out.`,
            ].join('\n')),
            '',
            'A cheat sheet is a memory aid, not authorisation. Goga can teach the commands; it cannot give permission.',
          ].join('\n\n'),
          timestamp: Date.now(),
        }
        this.brain.addMessage(reply); onToken?.(reply.content)
        return reply
      }
    }

    // "Run nmap at shop.example.com" — answered from the Toolbox, never run. The Security area
    // has exactly one way to reach a target (the single approved GET), so a request to run a
    // security tool is answered with that tool's verdict and refused, before any plan is made.
    const runRequest = userMessage.attachments?.length ? null : securityRunRequest(content)
    if (runRequest) {
      plannerDiagnostic('routing.decision', { task: content, route: 'security-refusal', agentTask: false })
      const tool = findTool(runRequest.tool)
      const body = tool
        ? [refusalFor(tool) ?? classifyRunRequest(runRequest.tool).refusal,
           '',
           `Verdict: ${tool.verdict}`,
           `Useful on a bounty: ${tool.usefulPart}`,
           `Gets the account banned or the person arrested: ${tool.bannedPart}`].join('\n')
        : classifyRunRequest(runRequest.tool).refusal
      const reply: ChatMessage = {
        id: nanoid(), role: 'assistant',
        content: `${body}\n\nIf you want to see what the tool does, ask me for its verdict or its commands — I'll read them from your cheat sheets.`,
        timestamp: Date.now(),
      }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }

    // "Scan a host" / "run a port scan on shop.example.com" — the same request with no tool
    // named. This used to fall through to the agent loop, which spent steps looking for a tool
    // to call; the verdict and the refusal belong in the answer instead.
    const unnamedRun = userMessage.attachments?.length ? null : securityUnnamedRunRequest(content)
    if (unnamedRun) {
      plannerDiagnostic('routing.decision', { task: content, route: 'security-refusal-unnamed', agentTask: false })
      const tools = unnamedRun.tools.map(id => findTool(id)).filter((t): t is NonNullable<typeof t> => !!t)
      const reply: ChatMessage = {
        id: nanoid(), role: 'assistant',
        content: unnamedRunRefusal(unnamedRun.phrase, tools),
        timestamp: Date.now(),
      }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }

    // "Look at the paper I opened" / "go to my browser and look at the video": find that
    // window (never Goga's own), read the real document or look at the page, then answer.
    // The old observation path below only saw the foreground window — which is Goga itself.
    const openTarget = this.agent.getState().status !== 'running' ? parseOpenObserve(content) : null
    if (openTarget) {
      plannerDiagnostic('routing.decision', { task: content, route: 'open-window-observe', agentTask: false })
      return this.observeOpenWindow(content, openTarget, onToken, signal)
    }

    // "Rephrase this…" on pasted text: rewrite it in full (in parts when long). The long-document
    // notes path would rewrite from a summary and drop details, and the action router could
    // mistake it for a PC task — a rewrite is always just writing.
    const rewrite = this.agent.getState().status !== 'running' ? rewriteRequest(content) : null
    if (rewrite && rewrite.text.length >= 60) {
      plannerDiagnostic('routing.decision', { task: rewrite.instruction, route: 'rewrite-in-parts', agentTask: false })
      return this.rewriteLongText(rewrite.instruction, rewrite.text, onToken, signal)
    }

    // Self-improvement: "improve yourself" / "work on gap 2", then "merge it" or "discard it".
    // Checked without awaiting, so ordinary messages keep their synchronous start.
    if (isWorkshopCommand(content)) {
      const selfImprove = await this.selfImproveCommand(content)
      if (selfImprove) return selfImprove
    }

    // "What tools do you need?" — answered from the real record of failures, not imagined.
    if (GAP_QUESTION.test(content) && content.length < 300) {
      plannerDiagnostic('routing.decision', { task: content, route: 'gap-report', agentTask: false })
      const report = gapJournal()?.report() ?? 'My gap journal is not running yet.'
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: `${report}\n\nEach of these can become a new tool or a fix. Tell me which one to work on first.`, timestamp: Date.now() }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }

    // "https://d2l.ai/ read and learn" — download the book, add it to the Library, study it.
    const link = isLearnFromLink(content) ? content.match(/https:\/\/[^\s"'<>]+/)?.[0] : undefined
    if (link && content.length < 400) {
      plannerDiagnostic('routing.decision', { task: content, route: 'learn-from-link', agentTask: false })
      void this.importBook(link.replace(/[.,;:!?)]+$/, ''))
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: `Getting the book from ${link} now. A big book can take a few minutes to download and read in; I'll tell you here when it's in my Library, then I'll study it while you're not chatting.`, timestamp: Date.now() }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }

    // "Watch this video and learn from it C:\…\lecture.mp4" — transcribe the recording, add the
    // transcript to the Library, then study it like a book. A local file (a long video is far too
    // big for Telegram), so this is a path, not a link.
    if (isLearnFromVideo(content) && content.length < 600) {
      const mediaPath = extractMediaPath(content)!
      plannerDiagnostic('routing.decision', { task: content, route: 'learn-from-video', agentTask: false })
      void this.studyVideo(mediaPath)
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: `Watching "${path.basename(mediaPath)}" now. I listen to the whole recording and write down everything that's said, then study those notes and turn them into skills. A long video (an hour or more) takes a while — I'll tell you here when the transcript is in my Library, and again once I've studied it. Ask "how is your studying going" any time.`, timestamp: Date.now() }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }

    // "Learn from the videos in C:\…\courses" — transcribe and study every recording in a folder.
    if (isLearnFromVideoFolder(content) && content.length < 600) {
      const folder = extractFolderPath(content)!
      plannerDiagnostic('routing.decision', { task: content, route: 'learn-from-video-folder', agentTask: false })
      void this.studyVideoFolder(folder)
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: `Looking in "${folder}" for videos and recordings. I'll go through them one by one — transcribe each, add it to my Library, and study it into skills. I'll tell you here how many I found and report as I finish each one.`, timestamp: Date.now() }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }

    // Honest web research (opt-in): "research X online", "search the web for X", "what did you
    // find about X online". Goga searches, reads a few real public pages, summarises each with his
    // own model, and recalls from source-grounded notes with the links — never during ordinary
    // chat, and never claiming a live visit. The honest counterpart to "I can't crawl a website".
    const wl = webLearn()
    if (wl && SettingsService.getInstance().get().webLearnEnabled && content.length < 400) {
      const sayWeb = (c: string): ChatMessage => { const m: ChatMessage = { id: nanoid(), role: 'assistant', content: c, timestamp: Date.now() }; this.brain.addMessage(m); onToken?.(c); return m }
      if (isWebRecall(content)) {
        plannerDiagnostic('routing.decision', { task: content, route: 'web-recall', agentTask: false })
        try { return sayWeb(await wl.answer(content)) } catch { return sayWeb("I couldn't pull that from my saved research just now — try again in a moment.") }
      }
      if (isLearnFromWeb(content) && extractTopic(content)) {
        const topic = extractTopic(content)
        plannerDiagnostic('routing.decision', { task: content, route: 'learn-from-web', agentTask: false })
        void this.studyWeb(topic)
        return sayWeb(`Searching the web about "${topic}" now. I'll read a few public pages, summarise each with my own model, and save source-grounded notes — then ask "what did you find about ${topic}" and I'll answer from those notes with the links. I only do this because you asked; I don't browse on my own, and I'll never claim I read a page live.`)
      }
      if (isWebSearch(content) && extractTopic(content)) {
        const topic = extractTopic(content)
        plannerDiagnostic('routing.decision', { task: content, route: 'web-search', agentTask: false })
        try {
          const hits = await wl.search(topic)
          if (hits.length === 0) return sayWeb(`I searched the web for "${topic}" but got nothing back — the search may be rate-limited right now. Try again in a moment.`)
          return sayWeb(`Here's what I found on the web for "${topic}" (links only — I haven't read or saved anything yet):\n\n${hits.map(h => `• ${h.title || h.url}\n  ${h.url}`).join('\n')}\n\nSay "research ${topic} online" and I'll read and remember them.`)
        } catch { return sayWeb(`I couldn't search the web just now (it may be rate-limited). Try again in a moment.`) }
      }
    }

    // "Learn from the book I gave you" / "what skills have you learned" — real study progress.
    // Only when that's the whole question: "why couldn't you…, second did you read…, third how is
    // your day" needs every part answered, so it goes to the brain with the study report in view.
    if ((BOOK_STUDY_REQUEST.test(content) || STUDY_QUESTION.test(content)) && content.length < 300 && !isCompoundQuestion(content)) {
      plannerDiagnostic('routing.decision', { task: content, route: 'book-study', agentTask: false })
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: bookStudy()?.report() ?? studyReport(this.library.list()), timestamp: Date.now() }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }

    // Self-testing on what he's studied: "quiz me [on X]", answering the served question,
    // "another" for a follow-up, "how am I doing". All local — the 14B writes and grades.
    const q = quiz()
    if (q) {
      const say = (content: string): ChatMessage => { const m: ChatMessage = { id: nanoid(), role: 'assistant', content, timestamp: Date.now() }; this.brain.addMessage(m); onToken?.(content); return m }
      if (QUIZ_HISTORY.test(content) && content.length < 120) { plannerDiagnostic('routing.decision', { task: content, route: 'quiz-history', agentTask: false }); return say(q.summary()) }
      if (QUIZ_REQUEST.test(content) && content.length < 200) {
        plannerDiagnostic('routing.decision', { task: content, route: 'quiz-make', agentTask: false })
        const notReady = q.notReady(); if (notReady) return say(notReady)
        this.pendingExercise = null
        try { const ex = await q.make(extractQuizTopic(content)); this.pendingExercise = ex; return say(formatExercise(ex)) }
        catch { return say("I couldn't put a question together just now — try again in a moment.") }
      }
      if (QUIZ_AGAIN.test(content) && q.hasSession()) {
        plannerDiagnostic('routing.decision', { task: content, route: 'quiz-again', agentTask: false })
        this.pendingExercise = null
        try { const ex = await q.followup(); this.pendingExercise = ex; return say(formatExercise(ex)) }
        catch { return say("I couldn't put the next question together just now — try again in a moment.") }
      }
      if (this.pendingExercise) {
        const ex = this.pendingExercise; this.pendingExercise = null
        if (/^\s*(skip|stop|cancel|never ?mind|forget it|no)\s*[.!]*$/i.test(content)) return say('Okay, skipped. Say "quiz me" whenever you want another.')
        plannerDiagnostic('routing.decision', { task: content, route: 'quiz-grade', agentTask: false })
        try { const review = await q.grade(ex, content); return say(formatReview(review, ex.bookTitle)) }
        catch { return say("I couldn't grade that just now — try answering again, or say \"quiz me\" for a fresh question.") }
      }
    }

    // "This is my new phone" / "is the device a smartphone?" after a new-device alert: say what
    // is really known, and remember the owner's answer, instead of inventing "authorized" lists.
    if (!isScheduledMessage(userMessage)) {
      const cutoff = Date.now() - 6 * 3_600_000
      const recent = () => this.brain.getHistory().filter(m => m.role === 'assistant' && m.timestamp > cutoff).slice(-6).reverse().map(m => m.content)
      const device = deviceAlertReply(content, recent, SettingsService.getInstance().get().userName)
      if (device) {
        if (device.fact) this.brain.addFact(device.fact, 'about_user')
        const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: device.reply, timestamp: Date.now() }
        this.brain.addMessage(reply); onToken?.(reply.content)
        return reply
      }
    }

    // "Go to sleep mode, good night": actually go to sleep by the clock (no agent task).
    if (SLEEP_REQUEST.test(content)) {
      const name = SettingsService.getInstance().get().userName
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: `Good night, ${name}. I'm going to sleep by the clock — still watching your PC and paper trades, and I'll study my books while it's quiet. Message me on Telegram or say "Hey Goga" to wake me.`, timestamp: Date.now() }
      this.brain.addMessage(reply); onToken?.(reply.content)
      setTimeout(() => { try { sleepNow() } catch { /* no window to hide */ } }, 1500)
      return reply
    }

    // Goga's own recurring tasks: "every hour check alpaca", "my scheduled tasks", "stop task 2".
    // A scheduled run never schedules again, so a task can't multiply itself.
    if (!isScheduledMessage(userMessage)) {
      const scheduleReply = this.scheduleCommand(content)
      if (scheduleReply) {
        const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: scheduleReply, timestamp: Date.now() }
        this.brain.addMessage(reply); onToken?.(reply.content)
        return reply
      }
    }
    // Jobs: "my jobs", "job <id>: yes", "start job: …". A job's question is answered only
    // when the message names that job, so an ordinary sentence is never taken as an answer.
    if (!isScheduledMessage(userMessage)) {
      const jobReply = this.jobCommand(content)
      if (jobReply) {
        this.brain.addMessage(jobReply); onToken?.(jobReply.content)
        return jobReply
      }
    }

    // "How does your trade watcher work?" / "analyze your code" — answer from the real
    // source files, so Goga describes himself as he is built, not as he imagines it.
    if (SELF_CODE_QUESTION.test(content) && this.agent.getState().status !== 'running') {
      plannerDiagnostic('routing.decision', { task: content, route: 'self-code', agentTask: false })
      return this.answerAboutOwnCode(content, onToken, signal)
    }

    if (isReadOnlyObservationRequest(content)) {
      plannerDiagnostic('routing.decision', { task: content, route: 'observation', agentTask: false })
      const result = await this.agent.runObservation(content, (abort, progress) =>
        observeScreen(this.registry, (messages, answerSignal) => this.answerObservation(messages, answerSignal), content, abort, progress), signal)
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: result, timestamp: Date.now() }
      this.brain.addMessage(reply)
      return reply
    }

    // ── The bounty routes, before the trading parsers ────────────────────────
    //
    // These have to come BEFORE the trader-mode block. "hunt in my signed-in cantina account"
    // contains "my ... account", which `parseTradingCommand` reads as a trading-account question
    // and answers with the paper ledger — so the hunt was never reached. Naming Cantina is what
    // makes it this route, and that check is here rather than after the trading parse.

    // "write up my Cantina hunt" — build the report from the checks that actually ran.
    const writeUp = userMessage.attachments?.length ? null : parseHuntWriteUpCommand(content)
    if (writeUp && this.huntOutcomes.length) {
      plannerDiagnostic('routing.decision', { task: content, route: 'hunt-writeup', agentTask: false })
      return this.writeUpHunt(onToken)
    }

    // "hunt in my signed-in Cantina account" — the AUTHENTICATED hunt. Distinguished from the
    // co-pilot run by naming his own account/session.
    const authHunt = userMessage.attachments?.length ? null : parseAuthenticatedHuntCommand(content)
    if (authHunt) {
      plannerDiagnostic('routing.decision', { task: content, route: 'authenticated-hunt', agentTask: false })
      return this.authenticatedHunt(onToken)
    }

    // "do a bounty for me in my open Cantina tab" — the co-pilot run: attach to the tab he already
    // has, narrate each step in chat, and stop for approval.
    const copilot = userMessage.attachments?.length ? null : parseCoPilotBountyCommand(content)
    if (copilot) {
      plannerDiagnostic('routing.decision', { task: content, route: 'copilot-bounty', agentTask: false })
      return this.coPilotBounty(onToken)
    }

    // "do a bounty on hackerone" — a HackerOne programme worked from its STORED record. It is its own
    // route because there may be no tab to attach to at all: the plan comes from the store, and the
    // run stops at an approval ask exactly like the Cantina one.
    const h1 = userMessage.attachments?.length ? null : parseHackerOneHuntCommand(content)
    if (h1) {
      plannerDiagnostic('routing.decision', { task: content, route: 'hackerone-hunt', agentTask: false })
      return this.hackerOneHunt(h1.programme, onToken)
    }

    // His words about a composed action, co-pilot or authenticated hunt. Checked before the
    // trading-intent route so a bounty approval cannot be read as a trade.
    if (this.pendingBounty || this.pendingHunt.length || this.pendingProgramChecks.length) {
      const pendingId = this.pendingBounty?.id ?? this.pendingHunt[0]?.id ?? this.pendingProgramChecks[0]?.id ?? null
      const decision = parseBountyApproval(content, pendingId)
      if (decision) {
        plannerDiagnostic('routing.decision', { task: content, route: 'bounty-decision', agentTask: false })
        return this.bountyDecision(decision, onToken)
      }
    }

    // "review this folder" runs the folder-review tool directly (reads every document and
    // looks at every image), so it doesn't depend on the planner picking the right tool.
    if (this.agent.getState().status !== 'running') {
      const folder = parseFolderReview(content)
      if (folder) {
        const reply = await this.runTradingCommand({ tool: 'files.reviewFolder', params: { path: folder.path } }, signal)
        this.brain.addMessage(reply); onToken?.(reply.content)
        return reply
      }
    }

    // Trader mode: a clear trading request runs the exact trading tool directly, so it always
    // works regardless of whether the local model emits perfect JSON.
    if (this.agent.getState().status !== 'running') {
      // "place it" after a trade plan PREPARES that exact order as an intent and asks for the
      // approval. It used to call trading.order, which sent the order to Alpaca with no gate at
      // all; it was only ever stopped by Alpaca's own price validation. Nothing is sent here.
      const placement = this.pendingPlan && PLACE_IT.test(content) ? this.pendingPlan : null
      if (placement) {
        this.pendingPlan = null
        const prepared = await this.runTradingCommand({
          tool: 'trading.order',
          params: {
            symbol: placement.symbol, side: placement.side, qty: placement.qty,
            stopPrice: placement.stop, takeProfit: placement.target,
            reason: 'Practice trade from the plan just shown (2:1 reward-to-risk, ATR stop).',
          },
        }, signal)
        // Only ever call it "prepared, waiting for approval" when it really was.
        if (!prepared.content.startsWith("Couldn't do that:")) {
          prepared.content += '\n\nNothing has been sent and nothing will be until you approve that exact order. '
            + 'Approve it on the Trading page (the "Approve and send paper order" button on that intent), '
            + 'or say "approve <the intent id above>" — that id, and only that id, is what the approval binds to.'
        }
        this.brain.addMessage(prepared); onToken?.(prepared.content)
        return prepared
      }
      // The press, by intent id. A short "place it" is not enough: the message must NAME the
      // intent id that was shown, so an approval can only ever bind to an order the user saw
      // with its pair, side, size, prices and id. "yes" / "ok" / "do it" match nothing here.
      const approval = parseIntentApproval(content)
      if (approval) {
        const reply = await this.runTradingCommand(
          { tool: 'broker.approveIntent', params: { intentId: approval.intentId, approved: approval.approved } },
          signal,
        )
        if (approval.approved && !reply.content.startsWith("Couldn't do that:")) {
          const sent = await this.runTradingCommand({ tool: 'broker.sendOrder', params: { intentId: approval.intentId } }, signal)
          reply.content += `\n\n${sent.content}`
        }
        this.brain.addMessage(reply); onToken?.(reply.content)
        return reply
      }
      const recent = this.brain.getHistory().slice(-4).map(m => m.content)
      if (isTradingScheduleRequest(content, recent)) {
        const s = SettingsService.getInstance().get()
        const account = await this.runTradingCommand({ tool: 'trading.account', params: {} }, signal)
        const reply: ChatMessage = { ...account, content: `${tradingScheduleReply(s.tradeWatchEnabled ?? true, !!s.autoTradeEnabled)}\n\n${account.content}` }
        this.brain.addMessage(reply); onToken?.(reply.content)
        return reply
      }
      // "Want me to check your Alpaca account?" → "you do that": show the account itself.
      const lastSaid = [...this.brain.getHistory()].reverse().find(m => m.role === 'assistant')?.content
      const agreedToAccountCheck = isActionProposal(lastSaid) && (isConfirmation(content) || startsWithAgreement(content))
        && /\b(alpaca|paper (trading )?account|trading account|account balance)\b/i.test(lastSaid ?? '') && !/\b(buy|sell|order)\b/i.test(lastSaid ?? '')
      // "…analyze AAPL and place a new buy order?" → "yes": analyze and plan it here. The 14B
      // planner looped on trading.analyze for 20 steps; the order still waits for "place it".
      const proposedSymbol = isActionProposal(lastSaid) && (isConfirmation(content) || startsWithAgreement(content))
        && /\b(buy|sell|trade|order|analy[sz](e|is)|technical)\b/i.test(lastSaid ?? '') ? proposalSymbol(lastSaid ?? '') : null
      if (proposedSymbol) {
        const side = /\b(sell|short)\b/i.test(lastSaid ?? '') && !/\bbuy\b/i.test(lastSaid ?? '') ? 'sell' : 'buy'
        const analysis = await this.runTradingCommand({ tool: 'trading.analyze', params: { symbol: proposedSymbol } }, signal)
        const plan = await this.runTradingCommand({ tool: 'trading.plan', params: { symbol: proposedSymbol, side } }, signal)
        const reply: ChatMessage = { ...plan, content: `${analysis.content}\n\n${plan.content}` }
        plannerDiagnostic('routing.decision', { task: content, route: 'agreed-trade-proposal', agentTask: false })
        this.brain.addMessage(reply); onToken?.(reply.content)
        return reply
      }
      const cmd = agreedToAccountCheck ? { tool: 'trading.account', params: {} } : parseTradingCommand(content)
      if (cmd) {
        const reply = await this.runTradingCommand(cmd, signal)
        this.brain.addMessage(reply); onToken?.(reply.content)
        return reply
      }
    }

    // ── The work that used to need a page ────────────────────────────────────
    //
    // Each of these has exactly one right tool and no planning to do, so it is parsed and
    // dispatched here rather than left to the planner. This is what makes chat the route that
    // acts: a scope question, a local file review, a venue read, a market backtest, a prepared
    // business action, a self-improvement decision and a developer run all reach their tool
    // from a sentence.
    if (this.agent.getState().status !== 'running') {
      const direct = this.directRoute(content)
      if (direct) {
        plannerDiagnostic('routing.decision', { task: content, route: `direct:${direct.calls.map(c => c.tool).join('+')}`, agentTask: false })
        const parts: string[] = []
        let incomplete = false
        for (const call of direct.calls) {
          const reply = await this.runTradingCommand({ tool: call.tool, params: call.params }, signal)
          parts.push(reply.content)
          const failed = !reply.content || reply.content.startsWith("Couldn't do that:")
          if (failed) {
            incomplete = true
            // A failed import is not a reason to skip the check that follows it: the check
            // runs against whatever program is already imported, and its answer is still the
            // one the user asked for. Any other failure ends the chain.
            if (call.tool !== 'security.importProgram') break
          }
        }
        const body = parts.filter(Boolean).join('\n\n')
        const withIntent: ChatMessage = {
          id: nanoid(), role: 'assistant', fromTools: true, timestamp: Date.now(),
          content: body ? `${direct.intent}\n\n${body}` : direct.intent,
        }
        this.brain.addMessage(withIntent); onToken?.(withIntent.content)
        if (incomplete) this.log.warn(`Direct route ${direct.calls.map(c => c.tool).join('+')} did not complete`)
        return withIntent
      }
    }

    const history = this.brain.getHistory()
    const lastAssistant = [...history].reverse().find(m => m.role === 'assistant')?.content

    // Discuss, then act: Goga described what it would do and asked; the user agreed.
    // A plan that operates the PC becomes a task; writing, organising or advice is
    // answered right here in chat, where the brain can see the conversation.
    let agreedInChat = false
    if (isActionProposal(lastAssistant) && (isConfirmation(content) || startsWithAgreement(content))) {
      if (planNeedsComputer(lastAssistant!) && this.agent.getState().status !== 'running') {
        const userName = SettingsService.getInstance().get().userName
        const asked = [...history].reverse().slice(1).find(m => m.role === 'user' && !isConfirmation(m.content))?.content ?? ''
        const added = isConfirmation(content) ? '' : `\n\n${userName} also said: ${content.slice(0, 600)}`
        const task = `${asked.slice(0, 1500)}\n\nPlan agreed with ${userName}: ${lastAssistant!.slice(0, 1200)}${added}`.trim()
        plannerDiagnostic('routing.decision', { task: content, route: 'agreed-proposal', agentTask: true })
        return this.startAgentTask(task, onTaskComplete)
      }
      agreedInChat = true
    }

    const vagueWebsite = !agreedInChat && isVagueOpenWebsite(content)
    const agentTask = !agreedInChat && (looksLikeAgentTask(content, lastAssistant)
      || (!isVagueOpenWebsite(content) && await this.brainWantsAction(content, lastAssistant, signal)))
    plannerDiagnostic('routing.decision', { task: content, vagueWebsite, agentTask, route: vagueWebsite ? 'clarify' : agentTask ? 'agent' : 'chat' })

    // "Open a website" with no named site/URL → ask which one instead of
    // starting an agent loop that would flail on an unknown target.
    if (vagueWebsite) {
      const reply = {
        id: nanoid(), role: 'assistant' as const,
        content: 'Which website would you like me to open? Tell me the site name or URL (for example, "open youtube.com").',
        timestamp: Date.now()
      }
      this.brain.addMessage(reply)
      return reply
    }

    // A big compound request becomes ONE job with sub-steps, not one enormous chat turn.
    // The job runs in the background, survives the window closing, and reports honestly.
    if (agentTask && looksLikeBigTask(content) && this.agent.getState().status !== 'running') {
      const job = this.jobsManager().create({ goal: content })
      plannerDiagnostic('routing.decision', { task: content, route: 'job', agentTask: false })
      const reply: ChatMessage = {
        id: nanoid(), role: 'assistant',
        content: `This is big enough to deserve its own worker, so I've made it job ${job.id} ("${job.title}"). It runs in the background — you can close the window and it keeps going. Watch it on the Jobs page; if it needs a decision from you it will stop and ask, here and there.`,
        timestamp: Date.now(),
      }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }

    // Route to agent loop for multi-step tasks
    if (agentTask) {
      let task: string
      if (CONFIRM_TRIGGERS.test(content.trim()) || isConfirmation(content)) {
        // "ok" / "proceed" only means anything if there is an earlier request it refers to.
        // The previous behaviour asked "What would you like me to proceed with? Please describe
        // the task." and threw that request away — the user had to re-type a URL they had
        // already sent. So the pending request is looked up and re-used, and a bare address
        // ("https://cantina.xyz") counts as a request because it names where to act.
        const agentStatus = this.agent.getState().status
        const pendingUserMsg = [...history].reverse()
          .find(m => m.role === 'user' && !CONFIRM_TRIGGERS.test(m.content.trim()))
        const hasPendingTask = !!pendingUserMsg && agentStatus === 'idle' &&
          (looksLikeAgentTask(pendingUserMsg.content) || namesATarget(pendingUserMsg.content))
        if (!hasPendingTask) {
          const clarify: ChatMessage = {
            id: nanoid(), role: 'assistant',
            content: 'What would you like me to proceed with? Please describe the task.',
            timestamp: Date.now()
          }
          this.brain.addMessage(clarify)
          return clarify
        }
        task = pendingUserMsg!.content
        plannerDiagnostic('routing.decision', { task, route: 'resume-pending-request', agentTask: true })
      } else {
        task = content
      }
      return this.startAgentTask(task, onTaskComplete)
    }

    const settings = SettingsService.getInstance().get()
    const useOllama = settings.primaryModel === 'ollama'

    // ── PRIMARY: Ollama (when selected) ──────────────────────────────────────
    if (useOllama) {
      const ollamaAvailable = await this.ollama.isAvailable()
      if (ollamaAvailable) {
        const thinking = await this.thinkWithOllama(content, onToken, signal)
        const acted = this.actOnDescription(content, thinking.content, onTaskComplete)
        if (acted) return acted
        const reply = this.grounded(thinking, content)
        this.brain.addMessage(reply)
        void this.factLearner.learnFrom(content.slice(0, 2000))
        return reply
      }
      this.log.warn('Ollama selected as primary but not available — falling back to LocalLlama')
    }

    // ── PRIMARY: node-llama-cpp local model ───────────────────────────────────
    if (this.llama.isReady()) {
      const thinking = await this.thinkWithLocalLlama(content, onToken, signal)
      const acted = this.actOnDescription(content, thinking.content, onTaskComplete)
      if (acted) return acted
      const reply = this.grounded(thinking, content)
      this.brain.addMessage(reply)
      void this.factLearner.learnFrom(content.slice(0, 2000))
      return reply
    }

    // If still loading, wait for it rather than answering with the weaker backup model
    const llamaState = this.llama.getState()
    if (llamaState.status === 'loading') {
      this.log.info(`LocalLlama still loading — waiting up to ${BRAIN_LOAD_WAIT_MS / 1000}s…`)
      const ready = await this.llama.waitWhileLoading(BRAIN_LOAD_WAIT_MS, signal)
      if (ready) {
        const thinking = await this.thinkWithLocalLlama(content, onToken, signal)
        const acted = this.actOnDescription(content, thinking.content, onTaskComplete)
        if (acted) return acted
        const reply = this.grounded(thinking, content)
        this.brain.addMessage(reply)
        void this.factLearner.learnFrom(content.slice(0, 2000))
        return reply
      }
    }

    // ── FALLBACK: Ollama text (optional) ─────────────────────────────────────
    const ollamaAvailable = await this.ollama.isAvailable()
    this.log.info(`LocalLlama status: ${llamaState.status} | Ollama available: ${ollamaAvailable}`)

    if (ollamaAvailable) {
      this.log.warn('LocalLlama unavailable — falling back to Ollama')
      const thinking = await this.thinkWithOllama(content, onToken, signal)
      const acted = this.actOnDescription(content, thinking.content, onTaskComplete)
      if (acted) return acted
      const reply = this.grounded(thinking, content)
      this.brain.addMessage(reply)
      void this.factLearner.learnFrom(content.slice(0, 2000))
      return reply
    }

    // ── LAST RESORT: book search ──────────────────────────────────────────────
    const chunks = this.library.search(content, 4)
    if (chunks.length > 0) {
      const reply = this.answerFromBooks(content, chunks)
      this.brain.addMessage(reply)
      return reply
    }

    // ── HONEST ERROR — report the real failure ────────────────────────────────
    const errorMsg = llamaState.error
      ? `Primary model failed to load: ${llamaState.error}`
      : `Primary model is ${llamaState.status}. Check Settings for model path and GPU configuration.`

    const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: errorMsg, timestamp: Date.now() }
    this.brain.addMessage(reply)
    return reply
  }

  private async answerObservation(messages: ObservationMessages, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw new Error('cancelled')
    const settings = SettingsService.getInstance().get()
    if (settings.primaryModel === 'ollama') return this.ollama.chat(messages, undefined, signal)
    if (!this.llama.isReady()) await this.llama.waitWhileLoading(BRAIN_LOAD_WAIT_MS, signal)
    if (signal.aborted) throw new Error('cancelled')
    if (!this.llama.isReady()) throw new Error('Configured local observation answerer is not ready')
    return this.llama.chat(messages, undefined, signal)
  }

  /** The job manager, required lazily so the chat path stays light. */
  private jobsManager() {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { jobs } = require('./jobs/instance') as typeof import('./jobs/instance')
    return jobs()
  }

  /** "my jobs", "job <id>", "job <id>: <answer>", "cancel job <id>", "start job: …". */
  private jobCommand(content: string): ChatMessage | null {
    const cmd = parseJobCommand(content)
    if (!cmd) return null
    const say = (text: string): ChatMessage => ({ id: nanoid(), role: 'assistant', content: text, timestamp: Date.now() })
    try {
      const manager = this.jobsManager()
      if (cmd.kind === 'list') {
        const view = manager.view()
        if (view.jobs.length === 0) return say('No jobs yet. Give me a big request and I will hand it to its own worker.')
        const lines = view.jobs.map(j => {
          const asking = j.state === 'waiting' && j.question ? ` — ASKING: ${j.question.text}` : ''
          return `• ${j.id} [${j.state}] ${j.title} — ${j.progress}${asking}`
        })
        return say(`${view.running} running, ${view.queued} queued, ${view.waiting} waiting on you (limit ${view.cap}).\n\n${lines.join('\n')}`)
      }
      if (cmd.kind === 'read') {
        const job = manager.get(cmd.id)
        if (!job) return say(`I have no job with the id ${cmd.id}. Say "my jobs" to see them.`)
        const parts = [`${job.title} [${job.state}]`, job.progress]
        if (job.question && job.state === 'waiting') parts.push(questionMessage(job))
        if (job.report) {
          parts.push(`WHAT YOU GET:\n${job.report.result.map(r => `- ${r}`).join('\n') || '- nothing'}`)
          parts.push(`NOT DONE:\n${job.report.notDone.map(r => `- ${r}`).join('\n') || '- nothing was left undone'}`)
        }
        return say(parts.join('\n\n'))
      }
      if (cmd.kind === 'answer') {
        manager.answer(cmd.id, cmd.answer)
        return say(`Sent to job ${cmd.id}. It carries on from there.`)
      }
      if (cmd.kind === 'cancel') {
        manager.cancel(cmd.id)
        return say(`Job ${cmd.id} is stopped. It kept the steps it had already done and wrote a report saying so.`)
      }
      if (cmd.kind === 'resume') {
        manager.resume(cmd.id)
        return say(`Job ${cmd.id} is running again from where it stopped.`)
      }
      const job = manager.create({ goal: cmd.goal })
      return say(`Started job ${job.id} ("${job.title}"). It is ${job.state}. Watch it on the Jobs page.`)
    } catch (err) {
      return say(err instanceof Error ? err.message : String(err))
    }
  }

  private startAgentTask(task: string, onTaskComplete?: (result: { status: 'success' | 'cancelled' | 'error'; reply: string; state: AgentState; error?: string }) => void): ChatMessage {
    // Guard: if the agent is already running a task, refuse rather than corrupt its state.
    // The callers check status before reaching here, but a race between two concurrent
    // messages (e.g. two Telegram updates in the same poll batch) can still arrive here
    // simultaneously. Throwing synchronously lets the caller surface a clean error.
    if (this.agent.getState().status === 'running' || this.agent.getState().status === 'waiting-approval') {
      throw new Error('a task is already running — wait for it to finish or use Stop')
    }
    let finished = false
    const finishOnce = (r: { status: 'success' | 'cancelled' | 'error'; reply: string; state: AgentState; error?: string }) => {
      if (finished) return
      finished = true
      try { onTaskComplete?.(r) } catch (cbErr) {
        this.log.warn(`onTaskComplete callback threw: ${cbErr instanceof Error ? cbErr.message : String(cbErr)}`)
      }
    }

    this.agent.run(task).then(async (reply) => {
      // The planner found nothing to do on the PC (a writing or thinking request routed
      // here): answer in chat instead of reporting a planning error.
      const ran = this.agent.getState()
      if (ran.status === 'error' && ran.error?.startsWith('planning_failed') && !ran.steps.some(s => s.tool)) {
        // An order that took no step did not happen. Answering it in chat is what produced
        // the replies that narrated an action Goga never took, so the reply here says what
        // is true instead: nothing ran, and what the user can say to get it moving.
        this.log.warn('Agent took no step on an action request — reporting that, not answering in chat')
        const honest = enforceHonestReply(reply, { acted: false })
        const msg: ChatMessage = {
          id: nanoid(), role: 'assistant',
          content: `${honest.content}\n\nI could not turn that into any step I can take. `
            + 'Name the site or the exact thing to do and I will go and do it — for example '
            + '"open hackerone.com/coinbase and read the scope", or "start Firefox and read that page".',
          timestamp: Date.now(), fromTools: true,
        }
        this.brain.addMessage(msg)
        getMainWindow()?.webContents.send('chat:message', msg)
        finishOnce({ status: 'error', reply: msg.content, state: ran, error: 'planning_failed: zero executable steps' })
        return
      }
      // Already held to its own step history by the agent loop, so it goes out as written.
      const msg: ChatMessage = { id: nanoid(), role: 'assistant', content: reply, timestamp: Date.now(), fromTools: true }
      this.brain.addMessage(msg)
      getMainWindow()?.webContents.send('chat:message', msg)
      const agentState = this.agent.getState()
      finishOnce({ status: agentState.status === 'stopped' ? 'cancelled' : 'success', reply, state: agentState })
    }, (err) => {
      const errMsg = err instanceof Error ? err.message : String(err)
      const msg: ChatMessage = {
        id: nanoid(), role: 'assistant',
        content: `Agent error: ${errMsg}`,
        timestamp: Date.now()
      }
      getMainWindow()?.webContents.send('chat:message', msg)
      finishOnce({ status: 'error', reply: msg.content, state: this.agent.getState(), error: errMsg })
    }).catch((unexpected) => {
      // Guards against synchronous throws inside the fulfilled handler leaking out unhandled.
      // finishOnce's boolean guard prevents double-completion if the fulfilled path already fired.
      const msg = unexpected instanceof Error ? unexpected.message : String(unexpected)
      this.log.warn(`startAgentTask: unexpected error in fulfilled handler: ${msg}`)
      finishOnce({ status: 'error', reply: `Agent error: ${msg}`, state: this.agent.getState(), error: msg })
    })

    const settings = SettingsService.getInstance().get()
    return {
      id: nanoid(), role: 'assistant',
      content: `On it, ${settings.userName}.`,
      timestamp: Date.now()
    }
  }

  /** Rewrite a long text in parts as asked, streaming it, keeping every detail. */
  private async rewriteLongText(instruction: string, text: string, onToken?: (token: string) => void, signal?: AbortSignal): Promise<ChatMessage> {
    const settings = SettingsService.getInstance().get()
    const status = (content: string) => getMainWindow()?.webContents.send('chat:message', { id: nanoid(), role: 'system', content, timestamp: Date.now() })
    const chat = async (messages: { role: 'system' | 'user'; content: string }[], tok: (t: string) => void, s?: AbortSignal) => {
      if (settings.primaryModel === 'ollama' && await this.ollama.isAvailable()) return this.ollama.chat(messages, tok, s)
      if (!this.llama.isReady()) await this.llama.waitWhileLoading(BRAIN_LOAD_WAIT_MS, s)
      return this.llama.chat(messages, tok, s)
    }
    this.log.info(`Rewriting a long text in parts (${text.length} chars): ${instruction.slice(0, 80)}`)
    let content: string
    try {
      content = await rewriteInParts(text, instruction, settings.userName, chat, onToken,
        (done, total) => { if (done === 0 && total > 1) status(`Rewriting your text in ${total} parts — each part appears as it's written, nothing is summarised away.`) },
        signal)
    } catch (err) {
      content = signal?.aborted ? 'Stopped.' : `I couldn't finish the rewrite: ${err instanceof Error ? err.message : String(err)}`
    }
    const reply: ChatMessage = { id: nanoid(), role: 'assistant', content, timestamp: Date.now() }
    this.brain.addMessage(reply)
    return reply
  }

  private workshop(): Workshop {
    return this.workshopInstance ??= new Workshop({
      projectRoot: app.getAppPath(),
      workDir: path.join(app.getPath('userData'), 'workshop'),
      ask: (messages, signal) => this.ollama.chatJson(messages, signal, SettingsService.getInstance().get().coderModelName || 'qwen2.5-coder:14b', { num_ctx: 16384, num_predict: 4096, temperature: 0.2 }),
      status: text => getMainWindow()?.webContents.send('chat:message', { id: nanoid(), role: 'system', content: text, timestamp: Date.now() }),
      log: this.log,
    })
  }

  /** Say something in chat outside a reply (the workshop finishing in the background). */
  /** Set up, list, pause or remove a recurring task from chat; null when it isn't about that. */
  private scheduleCommand(content: string): string | null {
    const s = scheduler()
    if (SCHEDULE_LIST.test(content)) return s?.summary() ?? 'My scheduler is not running yet.'
    if (SCHEDULE_STOP_ALL.test(content)) return s ? `Removed all ${s.removeAll()} scheduled task(s).` : 'My scheduler is not running yet.'
    const one = content.match(SCHEDULE_TASK_COMMAND)
    if (one) {
      if (!s) return 'My scheduler is not running yet.'
      const id = Number(one[2])
      const verb = one[1].toLowerCase()
      const task = verb === 'pause' ? s.setPaused(id, true) : /resume|unpause/.test(verb) ? s.setPaused(id, false) : s.remove(id)
      if (!task) return `I don't have a scheduled task ${id}. ${s.list().length ? `Say "my scheduled tasks" to see them.` : ''}`.trim()
      return verb === 'pause' ? `Paused task ${id} ("${task.request}").` : /resume|unpause/.test(verb) ? `Resumed task ${id}; next run at ${new Date(task.nextRun).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}.` : `Removed task ${id} ("${task.request}").`
    }
    const previous = () => [...this.brain.getHistory()].reverse().slice(1).find(m => m.role === 'user' && !isConfirmation(m.content))?.content
    const spec = parseSchedule(content, previous)
    if (!spec) return null
    if (!s) return 'My scheduler is not running yet, so I can\'t set that up right now.'
    plannerDiagnostic('routing.decision', { task: content, route: 'schedule', agentTask: false })
    try {
      const task = s.add(spec, 'user')
      const when = new Date(task.nextRun).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' })
      const what = task.kind === 'reminder' ? `remind you: ${task.request}` : `"${task.request}" and post the result here`
      const watcherNote = TRADING_SCHEDULE_TOPIC.test(task.request) ? '\n\n(Separately, I already check the paper account every 5 minutes and alert you right away about fills, stops and big moves.)' : ''
      return `Set up task ${task.id}: ${describeSchedule(task)} I'll ${what}. First run: ${when}.${watcherNote}\n\nSay "my scheduled tasks" to see them all, or "stop task ${task.id}" to remove it.`
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }

  /** Download a book from a link into the Library, and say how it went. Studying starts on its own. */
  private async importBook(url: string): Promise<void> {
    let file: string | null = null
    try {
      const doc = await findDocumentLink(url)
      file = await downloadDocument(doc)
      const meta = await this.library.ingest(file)
      this.post(`📚 "${meta.title}" is in my Library (${meta.chunkCount.toLocaleString('en-US')} passages, from ${doc}). I'll study it section by section while you're not chatting, and tell you when I'm done. Ask "how is your studying going" any time.`)
    } catch (err) {
      this.post(`I couldn't get that book: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      if (file) try { fs.rmSync(path.dirname(file), { recursive: true, force: true }) } catch { /* temp file */ }
    }
  }

  private async studyVideo(mediaPath: string): Promise<void> {
    if (!fs.existsSync(mediaPath)) {
      this.post(`I can't find that file: ${mediaPath}. Send me the full path to the video or audio file (for example C:\\Users\\you\\Videos\\lecture.mp4).`)
      return
    }
    try {
      const meta = await this.transcribeAndIngest(mediaPath)
      this.post(`📚 I've listened to "${path.basename(mediaPath)}" and added what was said to my Library as "${meta.title}" (${meta.chunkCount.toLocaleString('en-US')} passages). I'll study it section by section while you're not chatting and tell you when I'm done. Ask "how is your studying going" any time.`)
    } catch (err) {
      this.post(`I couldn't learn from that recording: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Opt-in web research: search, read a few public pages, extract claims, save verified notes. */
  private async studyWeb(topic: string): Promise<void> {
    const wl = webLearn(); if (!wl) return
    try {
      const { saved, skipped, blocked } = await wl.learn(topic, msg => this.post(`🔎 ${msg}`))
      if (blocked) { this.post(`I didn't save anything from the web: ${blocked}. Ask me to turn the web-note kill switch back on in Settings when you want saves to resume.`); return }
      this.post(formatFindings(topic, saved, skipped))
    } catch (err) {
      this.post(`I couldn't finish researching "${topic}": ${err instanceof Error ? err.message : String(err)}. The web search may be rate-limited — try again in a bit.`)
    }
  }

  private async studyVideoFolder(folder: string): Promise<void> {
    if (!fs.existsSync(folder)) { this.post(`I can't find that folder: ${folder}.`); return }
    const files = collectMedia(folder)
    if (files.length === 0) { this.post(`I didn't find any video or audio files in "${folder}" (I look for mp4, mkv, mov, mp3, m4a and the like).`); return }
    this.post(`Found ${files.length} recording${files.length === 1 ? '' : 's'} in "${folder}". I'll transcribe and study them one at a time.`)
    let ok = 0
    for (const [i, file] of files.entries()) {
      try {
        const meta = await this.transcribeAndIngest(file, `(${i + 1}/${files.length}) `)
        ok++
        this.post(`📚 (${i + 1}/${files.length}) "${path.basename(file)}" → my Library as "${meta.title}" (${meta.chunkCount.toLocaleString('en-US')} passages).`)
      } catch (err) {
        this.post(`(${i + 1}/${files.length}) I couldn't do "${path.basename(file)}": ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    this.post(`Done transcribing ${ok} of ${files.length}. I'll study them section by section while you're not chatting — ask "how is your studying going" any time.`)
  }

  /** Transcribe one media file and add the transcript to the Library; returns the book meta. */
  private async transcribeAndIngest(mediaPath: string, prefix = ''): Promise<{ title: string; chunkCount: number }> {
    let transcript: string | null = null
    try {
      let reported = -1
      let slowNote = ''
      transcript = await transcribeMedia(mediaPath, {
        // A long recording is switched to a faster model automatically; say so once.
        onModel: name => { if (name !== (SettingsService.getInstance().get().whisperModel)) slowNote = ` (using the faster "${name}" model for speed)` },
        onProgress: (done, total) => {
          const pct = total > 0 ? Math.round((done / total) * 100) : 0
          if (pct >= reported + 25) { reported = pct; this.post(`🎧 ${prefix}Transcribing "${path.basename(mediaPath)}"${slowNote}: ${progressText(done, total)}.`); slowNote = '' }
        },
      })
      // For a video, also read the slides / on-screen text with the vision model and append
      // them to the transcript, so what Goga studies includes what was shown, not only said.
      if (isVideoFile(mediaPath) && (SettingsService.getInstance().get().videoReadFrames ?? true)) {
        this.post(`👀 ${prefix}Now reading the slides and on-screen text in "${path.basename(mediaPath)}"…`)
        let vreported = -1
        const visuals = await readVisuals(mediaPath, {
          onProgress: (done, total) => { const pct = total > 0 ? Math.round((done / total) * 100) : 0; if (pct >= vreported + 50) { vreported = pct; this.post(`👀 ${prefix}Reading frames: ${pct}% (${done}/${total}).`) } },
        })
        if (visuals) fs.appendFileSync(transcript, visuals)
      }
      return await this.library.ingest(transcript)
    } finally {
      if (transcript) try { fs.rmSync(path.dirname(transcript), { recursive: true, force: true }) } catch { /* temp file */ }
    }
  }

  private post(content: string): void {
    const message: ChatMessage = { id: nanoid(), role: 'assistant', content, timestamp: Date.now() }
    this.brain.addMessage(message)
    getMainWindow()?.webContents.send('chat:message', message)
    messageOwnerOnPhone(content)
  }

  /** The workshop's chat commands (null when the message isn't one). */
  private async selfImproveCommand(content: string): Promise<ChatMessage | null> {
    const say = (text: string): ChatMessage => { const m: ChatMessage = { id: nanoid(), role: 'assistant', content: text, timestamp: Date.now() }; this.brain.addMessage(m); return m }
    const shop = this.workshop()
    const waiting = shop.pending()

    if (RESTART_REPLY.test(content)) {
      setTimeout(() => { app.relaunch(); app.exit(0) }, 1500)
      return say("Restarting now — I'll be back in a few seconds.")
    }
    if (waiting && DISCARD_REPLY.test(content)) {
      shop.discard()
      return say(`Discarded the change ("${waiting.summary}"). Nothing in my real code was touched.`)
    }
    if (waiting && MERGE_REPLY.test(content)) {
      // The workshop is proposal-only (D-046/D-048): installing a self-change requires a one-time,
      // owner-authorized approval bound to the exact proved diff, which a typed "merge it" is not.
      // That gated install lives in the supervised self-improvement loop (the Self-improve page).
      return say(`I can't install a change from chat anymore — a typed "merge it" isn't a bound, single-use approval, so it could be faked. To put a self-change into my real code it has to go through my supervised self-improvement loop on the **Self-improve page**, which reproduces the defect with a failing test, fixes it, re-proves it, and only installs when you approve the exact diff there. Say "discard it" if you want to drop this workshop proposal ("${waiting.summary}").`)
    }
    if (!IMPROVE_REQUEST.test(content) || content.length > 600) return null

    if (shop.isBusy()) return say("I'm already working on a change — I'll post it here when it's ready.")
    if (waiting) return say(`A change is already waiting for you: "${waiting.summary}". Say "merge it" or "discard it" first.`)
    let goal = content
    const n = gapNumber(content)
    // "please work and update your code" gives the coder nothing to do: offer real problems instead.
    if (!n && isVagueImproveRequest(content)) {
      const report = gapJournal()?.report()
      return say(`I'd like to, but I need a specific goal — my coding model fails on a general "update your code".${report ? `\n\nHere's what has actually gone wrong for me lately:\n${report}\n\nSay "work on gap 1" (or another number)` : '\n\nTell me'} or describe one exact change, for example "improve yourself: when a book download fails, try once more".`)
    }
    if (n) {
      const group = groupGaps(gapJournal()?.all() ?? [], new Date(Date.now() - 30 * 86_400_000))[n - 1]
      if (!group) return say(`There is no gap number ${n} in my report. Ask "what tools do you need" to see the list.`)
      goal = `Close this gap from Goga's own failure record: ${group.kind} on "${group.key}", ${group.count} time(s). The user asked: "${group.examples.join('"; "')}".`
    }
    plannerDiagnostic('routing.decision', { task: content, route: 'self-improve', agentTask: false })
    void shop.improve(goal).then(p => this.post([
      `**I wrote a change to myself and it passed the typecheck and all my tests** (${p.attempts} attempt${p.attempts === 1 ? '' : 's'}).`,
      `What it does: ${p.summary}`,
      `Files: ${p.files.join(', ')}`,
      ...safetyFilesTouched(p.files).map(s => `⚠️ **Safety file:** ${s.file} guards ${s.guards}. Please read this part of the change closely before merging — my tests can miss mistakes here.`),
      '```diff', diffForChat(p.diff), '```',
      'Please look it over. Say **"merge it"** to put it in my real code, or **"discard it"** to throw it away. Nothing has changed in my real code yet.',
    ].join('\n'))).catch(err => this.post(`I couldn't finish that change: ${err instanceof Error ? err.message : String(err)}\nMy real code was not touched.`))
    return say(`Starting my workshop on: ${goal.slice(0, 300)}\nI work on a private copy of my code, so nothing real changes. I'll write the change and a test with my coding model, then run the typecheck and all my tests. This takes a few minutes; I'll post the result here.`)
  }

  /** Answer a question about Goga himself with the matching parts of his source code in front of him. */
  private async answerAboutOwnCode(question: string, onToken?: (token: string) => void, signal?: AbortSignal): Promise<ChatMessage> {
    let ctx: { files: string[]; text: string }
    // 5000 keeps the prompt under LONG_TEXT_CHARS, so it is answered at once, not read "in parts".
    try { ctx = codeContext(sourceRoot(), question, 5000) } catch { ctx = { files: [], text: '' } }
    const userName = SettingsService.getInstance().get().userName
    const prompt = ctx.text
      ? `${userName} asked about your own code: "${question}"\n\nThese are the most relevant files of your real source code (TypeScript, an Electron app):\n${ctx.text}\n\nAnswer from this code only, in plain words for ${userName}: what it does, how, and anything that looks weak or missing. Name the files you mean. If the answer is not in these excerpts, say which part you could not see instead of guessing.`
      : `${userName} asked about your own code: "${question}". You found no matching source files for it. Say so honestly, and suggest asking with the feature's name (for example "how does your trade watcher work").`
    const answer = await this.answerInChat(prompt, onToken, signal)
    const content = ctx.files.length ? `${answer.content}\n\n_Read from: ${ctx.files.join(', ')}_` : answer.content
    const reply: ChatMessage = { ...answer, content }
    this.brain.addMessage(reply)
    return reply
  }

  /** Look at what the user already has open and answer their request from the real content. */
  private async observeOpenWindow(request: string, cmd: OpenObserveCommand, onToken?: (token: string) => void, signal?: AbortSignal): Promise<ChatMessage> {
    const status = (text: string) => getMainWindow()?.webContents.send('chat:message', { id: nanoid(), role: 'system', content: text, timestamp: Date.now() })
    status(cmd.kind === 'document' ? 'Finding the document you have open…' : `Switching to your ${cmd.kind === 'browser' ? 'browser' : 'window'} to look…`)
    let evidence
    try {
      evidence = await gatherOpenWindow(request, cmd, {
        listWindows: () => this.desktop.windowList(),
        focus: (pid, title) => focusWindowExact(pid, title),
        pressKey: key => this.desktop.pressKey(key),
        readWindowText: async () => {
          const id = await this.desktop.observeWindowIdentity(signal)
          const seen = await this.desktop.observeWindowText(id.title, id.pid, id.hwnd, signal)
          return { pid: id.pid, texts: seen.texts }
        },
        screenshotBase64: async () => (await this.desktop.screenshot()).base64,
        describeImage: (b64, prompt) => queryVision(b64, prompt),
        readDocument: file => this.library.readText(file),
        findDocument: async name => (await findRecentDocument(name)) ?? findDocument(name),
        wait: ms => new Promise(r => setTimeout(r, ms)),
        selfPid: process.pid,
      })
    } catch (err) {
      evidence = { ok: false, prompt: `I couldn't look at your open windows: ${err instanceof Error ? err.message : String(err)}` }
    }
    this.log.info(`Open-window observe (${cmd.kind}${cmd.play ? ', play' : ''}): ${evidence.ok ? `looked at "${evidence.target}"` : 'no target'}`)
    if (!evidence.ok) {
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', content: evidence.prompt, timestamp: Date.now(), fromTools: true }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }
    status(`Looking at "${evidence.target}"…`)
    const answer = await this.answerInChat(evidence.prompt, onToken, signal)
    const reply: ChatMessage = { ...answer, fromTools: true }
    this.brain.addMessage(reply)
    return reply
  }

  /**
   * A local source tree to review against, when the user has not named one.
   *
   * Only a WordPress tree is looked for, only under the user's own workspace, and only when
   * exactly one is found. Anything else returns null so the reply asks for the folder instead
   * of reviewing the wrong code.
   */
  private discoveredRoot(): string | null {
    try {
      const found = findWordPressCopies()
      return found.length === 1 ? found[0] : null
    } catch { return null }
  }

  /**
   * The co-pilot bounty run: attach to the Cantina tab the user already has open, narrate each step
   * in chat as it happens, and stop at an approval ask.
   *
   * Every narration line goes through `this.post`, which is the same channel every other progress
   * line in this app uses — so the user watches it in the chat as it happens, and the live log
   * records the same facts. Nothing is sent here: the run composes one exact action and stops.
   */
  private async coPilotBounty(onToken?: (token: string) => void): Promise<ChatMessage> {
    const narrate = (line: string): void => this.post(`🛰️ ${line}`)
    const session = braveCantinaSession()

    const result = await startCoPilotRun({
      driver: {
        attachExistingTab: () => session.attachExistingTab(),
        readOpenTab: () => session.readOpenTab(),
        visitInTab: url => session.visitInTab(url),
        currentTab: () => session.currentTab(),
      },
      narrate,
      resolveScope: programScopeResolver,
      candidates: () => candidatesFromProgram(activeProgram()),
    })

    this.pendingBounty = result.action
    if (!result.ok || !result.action) {
      narrate('Stopped there. Nothing was loaded, nothing was sent, and no report was written.')
    }
    const reply: ChatMessage = {
      id: nanoid(), role: 'assistant', fromTools: true, timestamp: Date.now(),
      content: result.message,
    }
    this.brain.addMessage(reply); onToken?.(reply.content)
    this.log.info(`Co-pilot bounty: ${result.ok ? 'action composed, waiting for approval' : 'stopped'}`)
    return reply
  }

  /**
   * The authenticated hunt: work INSIDE his signed-in session, read-only, one approval per request.
   *
   * The order is the safety model and it is enforced by the code, not by care:
   *
   *   1. Attach to the Cantina tab he already has. No tab, no hunt — never one opened for this.
   *   2. Read the account name off the page. If the page shows him signed OUT, stop: an
   *      authorisation check without a session proves nothing and sending one would be noise.
   *   3. Compose the plan — every step scope-checked, every write-shaped URL refused — and offer
   *      each to the single-use gate. NOTHING IS SENT until he approves a specific id.
   */
  private async authenticatedHunt(onToken?: (token: string) => void): Promise<ChatMessage> {
    const narrate = (line: string): void => this.post(`🛰️ ${line}`)
    const session = braveCantinaSession()

    narrate('Hunting inside your signed-in Cantina session. I will attach to the tab you already have open — not open a new one.')
    const attached = await session.attachExistingTab()
    if (!attached.ok || !attached.choice) {
      narrate(`Stopped: ${attached.message}`)
      return this.say(attached.message, onToken)
    }
    narrate(`Attached. ${attached.message}`)

    const read = await session.readOpenTab()
    if (!read.ok || !read.read) {
      narrate(`I could not read that page: ${read.message}`)
      return this.say(`I attached but could not read the page: ${read.message} Nothing was sent.`, onToken)
    }
    this.huntAccount = accountFromPage(read.read.text)
    narrate(this.huntAccount
      ? `The page shows your account as "${this.huntAccount}".`
      : 'The page does not show an account handle, so I will treat every response as inconclusive unless it states an owner.')

    const origin = originOf(read.read.url || attached.choice.tab.url)
    if (!origin) {
      narrate('That tab is not on an https host, so I will not send anything from it.')
      return this.say('The tab I attached to is not on an https host, so nothing was sent.', onToken)
    }

    const signed = detectCantinaSignedIn(read.read)
    if (signed.signedIn === false) {
      narrate(`You are signed out right now (${signed.evidence}). An authorisation check without a session proves nothing, so I will not run one. Sign in yourself, then ask again.`)
      return this.say('Your tab is signed out, so an authenticated check would prove nothing. I sent nothing. Sign in yourself and ask again.', onToken)
    }

    const scope = programScopeResolver(origin + '/')
    narrate(scope.allowed
      ? `Scope: ${origin} is IN SCOPE — ${scope.rule}.`
      : `Scope: ${origin} is refused — ${scope.reason}`)
    if (!scope.allowed) {
      return this.say(`I cannot work ${origin} because the programme's own rule does not cover it: ${scope.reason} Nothing was sent.`, onToken)
    }

    // Build the plan: the read-only recon, then one authorisation pair (own object = control,
    // ghost id = probe). The ghost id belongs to nobody, so no real person is named.
    narrate('Building the read-only plan. Every entry is a GET on your own account; nothing writes.')
    const plan = authenticatedReconPlan(origin)
    const ghost = freshGhostId()
    const authz = authorizationChecks({ origin, ownFinding: null, ghost })
    const steps = [...plan, ...authz.flatMap(c => c.control ? [c.control, c.probe] : [c.probe])]

    const composed = composeHunt(steps, { resolveScope: programScopeResolver, narrate })
    this.pendingHunt = composed.pending
    if (!composed.pending.length) {
      narrate('Nothing could be composed in scope, so nothing will be sent.')
    } else {
      narrate(`Composed ${composed.pending.length} exact GET(s) and stopped. Each needs its own approval.`)
    }

    // The client-trust checks settle what needs no request at all: whether the app ships an
    // anti-forgery token, whether user text is ever handed to the DOM as markup, whether any
    // privilege gate lives only in the browser, and whether identifier authorisation can be
    // tested honestly from this account. Settling them from the bundle touches nothing.
    const trust = await this.clientTrustChecks(origin, narrate)
    if (trust.length) {
      this.huntOutcomes.push(...trust.map(c => ({
        action: {
          id: c.id,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          title: c.title,
          huntClass: 'client-trust' as const,
          request: { method: 'GET' as const, url: `${origin}/ (the app's own bundle — no request was sent to answer this)`, authenticated: false },
          scopeRule: 'the bundle the app already serves to your browser',
          expect: c.observed,
          worthIfProven: 'a client-side weakness is rated on what it actually lets an attacker do, per the programme table',
        },
        evidence: null,
        verdict: c.verdict,
        note: c.why,
        leak: null,
      })))
    }

    return this.say(composed.message, onToken)
  }

  /**
   * Answer the client-trust questions from the app's own shipped bundle and the cookie flags.
   *
   * Two reads, neither of which sends anything to Cantina: the bundle is the same public JavaScript
   * the browser already downloaded, and the cookie flags come from the browser's own store — the
   * cookie VALUE is never read. When either cannot be read, the checks that depend on it come back
   * `inconclusive` rather than clean.
   */
  private async clientTrustChecks(origin: string, narrate: (line: string) => void): Promise<ClientCheck[]> {
    void origin
    narrate('Checking what the app\'s own JavaScript and cookie flags settle without sending a request.')
    let bundle = ''
    try {
      bundle = await braveCantinaSession().readSiteBundle()
    } catch { /* reported below as inconclusive, never as clean */ }

    let cookies: CookieFacts[] = []
    try {
      cookies = await braveCantinaSession().sessionCookieFlags()
    } catch { /* same */ }

    if (!bundle) {
      narrate('I could not read the app\'s bundle, so the checks that need it are reported as inconclusive, not clean.')
    }
    const checks = clientTrustChecks(bundle, cookies)
    for (const c of checks) narrate(`${c.title}: ${c.verdict.toUpperCase()} — ${c.observed}`)

    // Identifier authorisation is stated as a limit, not a check, when there is no own object.
    //
    // The question is whether HE has an object on CANTINA that could serve as the control. Goga's
    // local finding drafts are not Cantina objects — counting them made this claim a control
    // existed when it did not, so the count here is of published Cantina findings only, which
    // Goga has no way to read, and is therefore zero until he reports one. Saying so is the point.
    const testability = idorTestability(0)
    narrate(testability.testable
      ? `Identifier authorisation is testable: ${testability.why}`
      : 'Identifier authorisation cannot be tested honestly from this account. The reason goes in the report rather than a made-up result.')
    this.huntNotRun = [
      {
        what: 'identifier authorisation (IDOR)',
        why: testability.testable
          ? testability.why
          : testability.why,
      },
      {
        what: 'stored XSS viewed by another user',
        why: 'proving it needs a second account to open the page where the payload would render, and it would place a payload on a shared surface that another person may see. The bundle shows the app escapes raw HTML, which closes the obvious path, but that is not the same as proving every field is safe.',
      },
      {
        what: 'token-less state change (CSRF) carried out for real',
        why: 'the cookie flags and the absence of any anti-forgery token in the bundle answer the setup question, but confirming it would mean performing a state-changing request from another origin on your account. That is a write, so it was not done.',
      },
      {
        what: 'write-path authorisation',
        why: 'testing whether your account can modify someone else\'s object means writing to it. Not attempted; this run is read-only by design.',
      },
    ]
    return checks
  }

  /**
   * Build the write-up from the checks that actually ran, and say where it went.
   *
   * It refuses when nothing ran: an empty report would read as "I checked and it was clean", which
   * is a different claim from "I did not check".
   */
  private async writeUpHunt(onToken?: (token: string) => void): Promise<ChatMessage> {
    if (!this.huntOutcomes.length) {
      return this.say('No authenticated check has run yet, so there is nothing to write up. I will not produce an empty report — that would read as a clean result when nothing was checked.', onToken)
    }
    const dir = this.outputDir('goga-cantina-authenticated-hunt')
    try {
      await fs.promises.mkdir(dir, { recursive: true })
      const program = activeProgram()
      const scopeRule = program?.assets?.find(a => a.eligibleForSubmission)?.identifier ?? 'cantina.xyz'
      const md = buildWriteUp({
        programName: program?.name ?? 'Cantina Bug Bounty',
        programUrl: program?.url ?? 'https://bounties.cantina.xyz/cantina/bug-bounty',
        scopeRule,
        account: this.huntAccount,
        outcomes: this.huntOutcomes,
        generatedAt: new Date().toISOString(),
        environment: ['attached to the user\'s everyday Brave, existing Cantina tab', 'read-only GETs, one approval each',
          'client-trust checks read the app\'s own bundle and cookie flags; no request was sent for them'],
        notRun: this.huntNotRun,
      })
      const file = path.join(dir, 'Cantina-Authenticated-Hunt.md')
      await fs.promises.writeFile(file, md, 'utf8')
      const spoken = spokenSummary(this.huntOutcomes, program?.name ?? 'Cantina Bug Bounty')
      const reply = [
        `Write-up saved to \`${file}\`.`,
        '',
        '**Say this out loud:**',
        '',
        `> ${spoken}`,
        '',
        'Nothing was submitted. Submitting is your action.',
      ].join('\n')
      this.log.info(`Authenticated hunt write-up written to ${file}`)
      return this.say(reply, onToken)
    } catch (err) {
      return this.say(`I could not write the report: ${err instanceof Error ? err.message : String(err)}`, onToken)
    }
  }

  /**
   * The HackerOne programme run: a plan built from the programme's STORED record, class selection
   * driven by what the target actually sent, and a stop at one approval per request.
   *
   * Two reads happen before any check is composed, and both are ordinary unauthenticated page loads
   * of the programme's own listed assets — the same reads a browser would do while a person looked
   * at the site. They exist to answer one question honestly: what IS this target, so the classes can
   * follow its stack instead of a fixed list. Nothing is sent to any asset beyond those reads, and
   * no check is sent until he approves it by id.
   */
  private async hackerOneHunt(programmeWords: string | null, onToken?: (token: string) => void): Promise<ChatMessage> {
    const narrate = (line: string): void => this.post(`🛰️ ${line}`)

    const programs = (() => {
      try { return listPrograms().filter(p => p.source === 'hackerone') } catch { return [] }
    })()
    if (!programs.length) {
      return this.say('No HackerOne programme is imported, so there is nothing to work from the store. Import one on the Security page first. Nothing was sent.', onToken)
    }

    let chosen: { program: typeof programs[number]; eligibleWeb: number } | null = null
    if (programmeWords) {
      const named = resolveProgramme(programs, programmeWords)
      if (!named) {
        return this.say(`You named "${programmeWords}", and no HackerOne programme in the store matches it. The store holds: ${programs.map(p => p.name).join(', ')}. Nothing was sent.`, onToken)
      }
      chosen = { program: named, eligibleWeb: named.assets.filter(a => a.eligibleForSubmission).length }
      narrate(`Using the programme you named: ${named.name}, from the store.`)
    } else {
      chosen = widestProgramme(programs)
      if (chosen) narrate(`No programme was named, so I picked the one with the widest reachable web surface from the store: ${chosen.program.name} (${chosen.eligibleWeb} eligible web asset(s)).`)
    }
    if (!chosen) return this.say('No HackerOne programme in the store has an eligible web asset, so there is nothing an unauthenticated run could reach. Nothing was sent.', onToken)
    const program = chosen.program

    narrate(`Programme: ${program.name}. Source: the stored record (${program.assets.length} asset(s), ${program.assets.filter(a => a.eligibleForSubmission).length} eligible). Policy text is the programme's own.`)

    // Does he already have a tab on this programme's hosts? If not, say so — and offer, rather than open.
    const patterns = programHostPatterns(program)
    const session = braveCantinaSession()
    const attach = await session.attachExistingTabFor(patterns, program.name).catch(() => null)
    if (attach?.ok && attach.choice) {
      narrate(attach.message)
    } else {
      const msg = attach?.message ?? noProgramTabMessage(program.name, openableAssetFor(program))
      narrate(msg)
      // The plan does not need his tab: it is built from the store. So the run continues, and says why.
      narrate('I do not need a tab to build this plan — it comes from the stored programme. Continuing without one; the checks will go out unauthenticated.')
    }

    // The stack read: the programme's own best-ranked hosts, read once each with no session. This
    // uses the SAME ranking the plan uses, so the hosts whose stacks are read are the hosts the
    // checks will be aimed at — reading one set and probing another was the live run's second defect.
    const hostsForStack = eligibleHosts(program, 6)
    const observations: StackObservation[] = []
    narrate(`Reading ${hostsForStack.length} of the programme's own listed host(s) once each, with no session, to see what they are built with.`)
    for (const h of hostsForStack) {
      const url = h.url
      try {
        const r = await this.unauthenticatedGet(url)
        observations.push({ url, status: r.status, headers: r.headers ?? {}, body: r.body })
        narrate(`${url} — HTTP ${r.status}, ${r.bytes} bytes.`)
      } catch (err) {
        narrate(`${url} could not be read (${err instanceof Error ? err.message : String(err)}), so it contributes no stack signal.`)
      }
    }

    const marker = `osz${Date.now().toString(36)}`
    const plan = planProgramHunt({ program, observations, marker })
    narrate(plan.stackSentence)
    narrate(`Classes: ${plan.classes.chosen.map(c => `${c.cls}(${c.tier})`).join(', ') || 'none'}.`)
    if (plan.policyDrops.length) narrate(`The programme's own policy rules out ${plan.policyDrops.map(d => d.cls).join(', ')} — quoted in the plan below.`)
    if (plan.classes.dropped.length) narrate(`Not applicable here: ${plan.classes.dropped.map(d => `${d.cls} (${d.why})`).join('; ')}.`)

    const composed = composeProgramChecks(plan, narrate)
    this.pendingProgramChecks = composed.pending
    this.programRunName = program.name
    if (!composed.pending.length) narrate('Nothing could be composed in scope, so nothing will be sent.')
    else narrate(`Composed ${composed.pending.length} exact GET(s) and stopped. Each needs its own approval.`)

    const body = [plan.message, '', composed.message].join('\n')
    return this.say(body, onToken)
  }

  /**
   * ONE unauthenticated GET of a public page, for the HackerOne run.
   *
   * No cookie jar, no session, no credentials: a programme the user holds no account on is read the
   * way any anonymous visitor reads it. `redirect: 'manual'` so a redirect is reported rather than
   * followed off the programme's hosts, and the CORS answer is captured as headers so the judge can
   * read it instead of guessing.
   */
  private async unauthenticatedGet(url: string): Promise<{
    status: number; contentType: string; body: string; bytes: number
    corsOrigin?: string | null; corsCredentials?: boolean; headers?: Record<string, string | null>
  }> {
    const started = Date.now()
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
        accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
      },
    })
    const body = await res.text()
    const headers: Record<string, string | null> = {}
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
    const ms = Date.now() - started
    this.log.info(`HackerOne run: GET ${url} -> HTTP ${res.status} in ${ms} ms`)
    return {
      status: res.status,
      // The real content type, so the judge reads it as the server sent it.
      contentType: res.headers.get('content-type') ?? '',
      body,
      bytes: Buffer.byteLength(body, 'utf8'),
      corsOrigin: res.headers.get('access-control-allow-origin'),
      corsCredentials: /true/i.test(res.headers.get('access-control-allow-credentials') ?? ''),
      headers,
    }
  }

  /** Where a report for the user goes: their Documents folder, one folder per run. */
  private outputDir(name: string): string {
    const root = app.getPath('documents')
    return path.join(root, 'OS3', name)
  }

  /** Build the driver the authenticated hunt sends through: GET-in-tab only. */
  private huntDriver(): HuntDriver {
    const session = braveCantinaSession()
    return {
      get: async url => {
        const r = await session.fetchInTab(url)
        return { status: r.status, contentType: r.contentType, body: r.body, bytes: r.bytes }
      },
      signedIn: async () => {
        const read = await session.readOpenTab()
        if (!read.ok || !read.read) return { signedIn: null, evidence: read.message }
        const v = detectCantinaSignedIn(read.read)
        return { signedIn: v.signedIn, evidence: v.evidence }
      },
    }
  }

  /** Post one chat message and return it. */
  private say(content: string, onToken?: (token: string) => void): ChatMessage {
    const reply: ChatMessage = { id: nanoid(), role: 'assistant', fromTools: true, timestamp: Date.now(), content }
    this.brain.addMessage(reply); onToken?.(reply.content)
    return reply
  }

  /**
   * His words about the composed action.
   *
   * Approval runs it — once, in that tab, at that one address. A denial drops it. Either way the
   * action is gone from the gate afterwards, so a second "approve" cannot run it again.
   */
  private async bountyDecision(decision: { id: string; approved: boolean }, onToken?: (token: string) => void): Promise<ChatMessage> {
    const narrate = (line: string): void => this.post(`🛰️ ${line}`)
    let content: string

    // An authenticated-hunt check takes its own path: read-only, its own gate, and it records the
    // evidence into the run so the write-up is built from what actually happened.
    const isHunt = this.pendingHunt.some(h => h.id === decision.id)
    const isProgram = !isHunt && this.pendingProgramChecks.some(h => h.id === decision.id)
    if (isProgram) {
      if (!decision.approved) {
        const dropped = declineProgramCheck(decision.id)
        content = dropped.message
        narrate(content)
        this.pendingProgramChecks = this.pendingProgramChecks.filter(h => h.id !== decision.id)
      } else {
        const outcome = await runApprovedProgramCheck(decision.id, {
          driver: { get: url => this.unauthenticatedGet(url) },
          narrate,
        })
        this.pendingProgramChecks = this.pendingProgramChecks.filter(h => h.id !== decision.id)
        if (outcome) {
          this.programOutcomes.push(outcome)
          content = `Ran it once. ${outcome.verdict.toUpperCase()}: ${outcome.note}`
          if (this.pendingProgramChecks.length) {
            content += `\n\n${this.pendingProgramChecks.length} check(s) still waiting: `
              + this.pendingProgramChecks.map(h => `${h.id} (${h.title})`).join(', ')
          } else {
            content += '\n\nThat was the last check. Nothing was submitted — submitting is your action.'
          }
        } else {
          content = 'That check did not run. Nothing was sent.'
        }
      }
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', fromTools: true, timestamp: Date.now(), content }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }
    if (isHunt) {
      if (!decision.approved) {
        const dropped = declineHuntAction(decision.id)
        content = dropped.message
        narrate(content)
        this.pendingHunt = this.pendingHunt.filter(h => h.id !== decision.id)
      } else {
        const outcome = await runApprovedCheck(decision.id, {
          driver: this.huntDriver(),
          narrate,
          resolveScope: programScopeResolver,
          userAccount: this.huntAccount,
        })
        this.pendingHunt = this.pendingHunt.filter(h => h.id !== decision.id)
        if (outcome) {
          this.huntOutcomes.push(outcome)
          content = `Ran it once. ${outcome.verdict.toUpperCase()}: ${outcome.note}`
          if (this.pendingHunt.length) {
            content += `\n\n${this.pendingHunt.length} check(s) still waiting: `
              + this.pendingHunt.map(h => `${h.id} (${h.title})`).join(', ')
          } else {
            content += '\n\nThat was the last check. Say "write up my Cantina hunt" and I will build the report from what ran.'
          }
        } else {
          content = 'That check did not run. Nothing was sent.'
        }
      }
      const reply: ChatMessage = { id: nanoid(), role: 'assistant', fromTools: true, timestamp: Date.now(), content }
      this.brain.addMessage(reply); onToken?.(reply.content)
      return reply
    }

    if (!decision.approved) {
      const dropped = declineAction(decision.id)
      content = dropped.message
      narrate(content)
    } else {
      const run = await approveAndRun(decision.id, {
        driver: {
          attachExistingTab: () => braveCantinaSession().attachExistingTab(),
          readOpenTab: () => braveCantinaSession().readOpenTab(),
          visitInTab: url => braveCantinaSession().visitInTab(url),
          currentTab: () => braveCantinaSession().currentTab(),
        },
        narrate,
        resolveScope: programScopeResolver,
        candidates: () => candidatesFromProgram(activeProgram()),
      })
      content = run.message
    }
    this.pendingBounty = null
    const reply: ChatMessage = {
      id: nanoid(), role: 'assistant', fromTools: true, timestamp: Date.now(), content,
    }
    this.brain.addMessage(reply); onToken?.(reply.content)
    return reply
  }

  /**
   * The one-tool routes, in the order they are tried.
   *
   * Returns null when the message is not one of them, so ordinary conversation and open-ended
   * work still reach the planner. Every branch here is a request that used to be answerable
   * only by pressing a button on a page.
   */
  private directRoute(content: string): { calls: { tool: string; params: Record<string, unknown> }[]; intent: string } | null {
    // "work grant: 9dbac0d6d1ba3460" — the user is handing over an approval that already exists.
    // It was read as a research request once and produced four web searches. A grant is a
    // single-use approval for one exact target and method, so the work is to spend it there.
    const grant = parseGrantCommand(content, pendingGrants())
    if (grant) {
      if (!grant.live) return { calls: [], intent: grant.intent }
      if (grant.live.method.toUpperCase() !== 'GET') {
        return {
          calls: [],
          intent: `Your approval ${grant.grantId} is for a ${grant.live.method} to ${grant.live.target}, and the only request I can send is a GET. Nothing was sent. Approve a GET for that target and I will use it once.`,
        }
      }
      return {
        calls: [{ tool: 'security.probe', params: { target: grant.live.target, grantId: grant.grantId } }],
        intent: grant.intent,
      }
    }

    // "what is in your security store" — read the store, never answer from the model. A live
    // chat answer invented two program names for this question; the store has five, with real
    // asset counts, and 98 audit entries.
    const store = parseStoreQuestion(content)
    if (store) return { calls: [{ tool: store.tool, params: store.params }], intent: store.intent }
    // "attach to brave" / "check the cantina sign-in" — the Security page's Brave buttons, from
    // chat, so a run that can't attach can be told to attach rather than only window-shop.
    const brave = parseBraveCommand(content)
    if (brave) return { calls: [{ tool: brave.tool, params: brave.params }], intent: brave.intent }

    // "do one xss bounty for me" - an XSS is proven from source, never from a scan. A live run
    // reached lab.scan three times against a target id that was never declared. This route is
    // checked first, because it is the only one that can produce evidence.
    if (XSS_REQUEST.test(content) && !parseScopeQuestion(content)) {
      // Honest routing: honour an explicit not-WordPress / in-scope exclusion; don't force the
      // local WordPress proof path. There is no in-scope external hunting route here; nothing
      // verified in scope is not the same as a finding; can't conjure a verified in-scope bug;
      // can't promise payout. Nothing is sent. Say so plainly.
      if (excludesWordPress(content)) {
        return {
          calls: [],
          intent:
            'You ruled out the local WordPress proof path, so I did not run it. The local WordPress route can prove a '
            + 'value reaching the DOM on a local copy; it cannot show a verified in-scope finding on cantina.xyz / '
            + 'cantina.security. Goga can attach to Brave, read the program scope, and prepare an approval-gated in-scope '
            + 'attempt, but can\'t conjure a verified in-scope bug or promise payout. Nothing verified in scope, and nothing '
            + 'was sent. Tell me exactly which in-scope target/page to test, or accept the local WordPress proof as a '
            + 'separate step.',
        }
      }
      const roots = [rememberedRoot(), ...findWordPressCopies()].filter((r): r is string => !!r)
      const decision = decideXssRoute(Array.from(new Set(roots)))
      if (decision.route === 'wp-local' && decision.root && decision.file) {
        return {
          calls: [{ tool: 'lab.wpXssPath', params: { root: decision.root, file: decision.file } }],
          intent: `The local WordPress path is the one that can show an XSS, so I took it - not a scan. ${decision.why}\n\n`
            + `Reading ${decision.file} in ${decision.root}, then reproducing that line on this machine and checking whether it actually runs.`,
        }
      }
      // No tree, or more than one: say which, and what would settle it. No tool is called,
      // because a scan cannot answer the question that was asked.
      return { calls: [], intent: `${decision.why}\n\n${decision.next}` }
    }
    // "use C:\src\wordpress as my local copy" — remember the folder, so a review can name
    // just the file from then on.
    const root = parseLocalRootCommand(content)
    if (root) {
      const saved = rememberRoot(root.root)
      return {
        calls: [{ tool: 'security.indexTarget', params: { root: saved } }],
        intent: `Remembered ${saved} as the local copy to review.`,
      }
    }

    // "is status.coinbase.com in scope for coinbase" — answered from the imported program's
    // own rules, never from a model's recollection of them.
    const scope = parseScopeQuestion(content)
    if (scope) {
      // Importing reads the program's published policy and grants nothing; it is what makes
      // the scope check possible. Then the check itself, against that program's own rules.
      const calls = scope.program
        ? [
            { tool: 'security.importProgram', params: { handle: scope.program } },
            { tool: 'security.checkTarget', params: { target: scope.target } },
          ]
        : [{ tool: 'security.checkTarget', params: { target: scope.target } }]
      return {
        calls,
        intent: scope.program
          ? `Checking ${scope.target} against ${scope.program}'s published scope.`
          : `Checking ${scope.target} against the active program's scope.`,
      }
    }

    // "review wp-includes/class-wp-http.php in the local WordPress copy" — the Grimoire, on a
    // file the user is allowed to read. The folder comes from what the user pointed at, or
    // from a WordPress tree found in their own workspace. Two candidates is a question, not a
    // guess.
    const review = parseLocalReview(content, rememberedRoot() ?? this.discoveredRoot())
    if (review) {
      return {
        calls: [{ tool: 'security.reviewFile', params: { root: review.root, path: review.path } }],
        intent: `Reviewing ${review.path} in ${review.root} with the specialist reviewers.`,
      }
    }
    // It names a file to review, but there is no folder to review it in. Ask for one, and say
    // how to give it — this used to reach the planner and become eight failing steps.
    if (looksLikeLocalReview(content)) {
      const known = rememberedRoot()
      const found = findWordPressCopies()
      const why = found.length > 1
        ? `I found more than one source tree, so I will not guess: ${found.join(', ')}.`
        : known
          ? `The folder I had was ${known}, which cannot be read.`
          : 'I do not have a local copy to look in.'
      return {
        calls: [],
        intent: `${why} Tell me the folder — "use C:\\path\\to\\copy as my local copy" — and I will review the file in it.`,
      }
    }

    // "how is my pivex account doing" — the Practice page's reads, from chat.
    const venue = parseVenueCommand(content)
    if (venue) return { calls: [{ tool: venue.tool, params: venue.params }], intent: venue.intent }

    // "read the ai-trader feed" / "ai-trader journal" — read-only, never an executor.
    const aitrader = parseAiTraderCommand(content)
    if (aitrader) return { calls: [{ tool: aitrader.tool, params: aitrader.params }], intent: aitrader.intent }

    // "backtest my watchlist" — the Markets page's operations, from chat.
    const markets = parseMarketsCommand(content)
    if (markets) return { calls: [{ tool: markets.tool, params: markets.params }], intent: markets.intent }

    // "check my apps" — a fresh health check, not just the last one.
    const monitor = parseMonitorCommand(content)
    if (monitor) return { calls: [{ tool: monitor.tool, params: monitor.params }], intent: monitor.intent }

    // "draft an email to sam@example.com about the invoice" — prepared, never sent.
    const business = parseBusinessPrepare(content)
    if (business) return { calls: [{ tool: business.tool, params: business.params }], intent: business.intent }

    // "install it" / "discard it" after a self-improvement run.
    const evolution = parseEvolutionDecision(content)
    if (evolution) return { calls: [{ tool: evolution.tool, params: evolution.params }], intent: evolution.intent }

    // "developer mode: the browser retries a failing page".
    const developer = parseDeveloperCommand(content)
    if (developer) return { calls: [{ tool: developer.tool, params: developer.params }], intent: developer.intent }

    return null
  }

  /** Run a parsed trading command directly and format the result as a chat reply. */
  private async runTradingCommand(cmd: { tool: string; params: Record<string, unknown> }, signal?: AbortSignal): Promise<ChatMessage> {
    const result = await this.registry.execute(cmd.tool, cmd.params, { abortSignal: signal ?? new AbortController().signal })
    let content: string
    if (!result.success) content = `Couldn't do that: ${result.error}`
    else if (typeof result.data === 'string') content = result.data
    else if (result.data && typeof result.data === 'object' && 'readable' in result.data) content = String((result.data as { readable: string }).readable)
    else content = '```json\n' + JSON.stringify(result.data, null, 2) + '\n```'
    // Remember a plan so "place it" can PREPARE exactly it. Preparing is all chat can do: the
    // order still waits for the user's approval of that exact intent.
    if (cmd.tool === 'trading.plan' && result.success && result.data && typeof result.data === 'object') {
      const p = result.data as { symbol: string; side: 'buy' | 'sell'; stop: number; suggestedQty: number; targets?: { r: number; price: number }[] }
      const target = p.targets?.find(t => t.r === 2)?.price
      this.pendingPlan = target ? { symbol: p.symbol, side: p.side, stop: p.stop, target, qty: p.suggestedQty } : null
    } else if (cmd.tool === 'trading.order' || cmd.tool === 'broker.sendOrder') { this.pendingPlan = null }
    this.log.info(`Trader mode: ${cmd.tool} ${result.success ? 'ok' : 'failed'}`)
    return { id: nanoid(), role: 'assistant', content, timestamp: Date.now(), fromTools: true }
  }

  /**
   * Hold a chat answer to what actually happened in this turn.
   *
   * A chat answer is written by a local model with no tools in front of it. It still writes
   * "I've opened it" and "I've searched for that". Since nothing ran, those sentences are
   * removed and replaced with what is true; a reply that denies an ability Goga has is
   * replaced with the real capability and its specific limits. The old behaviour — keeping
   * the false sentence and adding a warning underneath — was the bug.
   *
   * `acted` is false here by construction: this method is the chat path.
   */
  private grounded(reply: ChatMessage, asked?: string): ChatMessage {
    const honest = enforceHonestReply(reply.content, { acted: false })
    if (honest.corrected) this.log.warn(`Chat reply corrected (${honest.reason}): it did not match anything that ran`)
    const content = honest.content
    if (asked) gapJournal()?.record(gapFromChat(asked, content))
    return { ...reply, content }
  }

  /** For a message the phrase rules did not recognise: does the brain read it as a request to act now? */
  private async brainWantsAction(content: string, lastAssistant: string | undefined, signal?: AbortSignal): Promise<boolean> {
    if (isConversationalQuestion(content) || isConfirmation(content) || content.length > 600 || !this.llama.isReady()) return false
    if (this.agent.getState().status === 'running' || this.agent.getState().status === 'waiting-approval') return false
    // The brain has no one-word limit: stop it as soon as it has answered, and after 10 s.
    const stop = new AbortController()
    const timer = setTimeout(() => stop.abort(), 10_000)
    signal?.addEventListener('abort', () => stop.abort(), { once: true })
    let said = ''
    try {
      said = await this.llama.chat(routeQuestion(content, lastAssistant), token => {
        said += token
        if (parseRoute(said)) stop.abort()
      }, stop.signal)
    } catch { /* stopped once answered, or failed: use what was said */ } finally { clearTimeout(timer) }
    const route = parseRoute(said)
    plannerDiagnostic('routing.brain', { task: content, route })
    return route === 'act' && !signal?.aborted
  }

  /**
   * A chat reply that is a plan instead of an action.
   *
   * Two live turns did exactly this: "https://cantina.xyz" and "…/bug-bounty read scope and do
   * bounty" were answered with a numbered plan and no tool call, then caught by the honesty
   * check as "only text, nothing ran". The catch was right and the work still did not happen.
   * When the reply is a plan and the request names where to act, the request goes to the agent
   * loop unchanged — with the act instruction the agent loop adds — rather than being answered
   * with the plan.
   *
   * Returns the acknowledgement message when it took over, or null to let the chat answer stand.
   */
  private actOnDescription(
    content: string,
    reply: string,
    onTaskComplete?: (result: { status: 'success' | 'cancelled' | 'error'; reply: string; state: AgentState; error?: string }) => void,
  ): ChatMessage | null {
    if (this.agent.getState().status === 'running' || this.agent.getState().status === 'waiting-approval') return null
    if (!namesATarget(content)) return null
    if (!isPlanWithoutAction(reply)) return null
    this.log.warn('Chat reply was a plan with no action — handing the original request to the agent loop instead')
    plannerDiagnostic('routing.decision', { task: content, route: 'described-not-acted', agentTask: true })
    return this.startAgentTask(content, onTaskComplete)
  }

  private async buildSystemPrompt(userInput: string): Promise<string> {
    const settings = SettingsService.getInstance().get()
    const facts = await this.brain.findRelevantFacts(userInput)
    const books = this.library.list()
    const bookChunks = this.library.search(userInput, 3)
    const remembered = await this.brain.rememberConversations(userInput)
    const routine = ROUTINE_QUESTION.test(userInput) ? routineSummary(settings.userName) : ''

    const now = new Date()
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    const currentDate = new Intl.DateTimeFormat('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: tz }).format(now)
    const currentTime = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true, timeZone: tz }).format(now)

    return `${gogaIdentity(settings.userName, settings.personality)}

Right now you are chatting with ${settings.userName} (by text, voice or Telegram).

Current date and time: ${currentDate}, ${currentTime} (${tz})

What you know about ${settings.userName}:
${facts.length > 0 ? facts.map(f => `- ${f.content}`).join('\n') : '- Still getting to know them.'}
${remembered ? `\n${remembered}\nWhen ${settings.userName} asks about an earlier conversation or says "continue", use these notes. If they don't cover what was asked, say you don't remember that part rather than guessing.\n` : ''}${routine ? `\n${routine}\n` : ''}
Books you have read:
${books.length > 0 ? books.map(b => `- "${b.title}"`).join('\n') : '- None yet.'}

${bookChunks.length > 0 ? `Relevant book passages:\n${bookChunks.map(c => c.text).join('\n---\n').slice(0, 1200)}` : ''}
${skillsForPrompt(matchSkills(bookStudy()?.skills() ?? [], userInput)).slice(0, 1500)}
${(STUDY_QUESTION.test(userInput) || BOOK_STUDY_REQUEST.test(userInput)) && bookStudy() ? `\nYour real study progress (report only this, never invent it):\n${bookStudy()!.report().slice(0, 1500)}\n` : ''}

You can read all of your own source code and change any of it. When asked to improve yourself with a specific goal (or "work on gap N"), your workshop writes the change on a private copy with your coding model and keeps it only if the typecheck and every test pass; ${settings.userName} reviews it and says "merge it" to put it in your real code (changes to your safety files are flagged for a close look). A real-money trading address and code that reads stored keys are always refused. A vague "update your code" is not enough for your coding model; ask what to change or offer your gap list.

You can also operate this PC: browser, files, apps, desktop. You can design electronics too: look up real parts and build circuits (netlist, parts list, rule check) with KiCad on this PC, and work in ${settings.userName}'s Flux (flux.ai) circuit-board projects when Flux is connected in Settings. Like Schematik, you can make Arduino, ESP32 and Raspberry Pi Pico projects (code, parts to buy, wiring, build steps), compile them and upload them to a plugged-in board, and read ${settings.userName}'s Schematik (schematik.io) projects. You are also ${settings.userName}'s trading coach: with real prices and history (US stocks, ETFs, crypto, forex) you read charts, test strategies on history, and place practice trades with fake money in a paper account, within ${settings.userName}'s risk rules. You do not know current prices from memory: never state one without fetching it. Teach the why (trend, risk per trade, stops, position size, keeping a journal), be honest that no one can predict markets, and never promise profit. ${settings.userName}'s practice goal is to protect capital (risk 1% or less per trade), be consistent over many trades, and beat buy-and-hold — NOT to hit a fixed monthly dollar amount. If ${settings.userName} names an unrealistic target (for example "$3000/month", which on this account is ~3%/month — better than almost every professional fund), gently reset it: steady ~1%/month with no big drawdowns is already excellent, and chasing a dollar figure causes overtrading and losses. Income follows the skill, not the other way around. For electronics, plan the blocks, parts and power first, and point out anything that needs an engineer's review (safety, medical use, mains power).When ${settings.userName} tells you to do something, you do it. An order is not a topic to discuss: "open X", "go to Y", "search for Z", "do a bounty on Coinbase", "check whether that's in scope" are instructions, and you carry them out and then report what happened. You have a browser you drive yourself (Firefox, your own profile): you can open a page, read its text, find and click elements, type into fields, wait for something to appear, take a screenshot, and learn a site so the next visit is quicker. You can also read and change your own source code, install an approved program, check a bug-bounty program's scope, and prepare a trade. Use them. Do not ask "want me to go ahead?" for ordinary work — go and do it, then say what you found. The only things you stop for are the ones that genuinely need ${settings.userName}: signing in as them, a two-factor code, accepting terms, moving money, submitting a report, or a choice between two things that match equally. When you hit one of those, say exactly which one it is and what ${settings.userName} should do, having actually tried first. Never say you are unable to act in general — you can. In this reply itself, if you have not run a tool, you have not done anything: never write "I've opened", "I've searched" or "I've checked" unless a tool in this turn really did it. Never describe what a page usually contains — read it, then report what it said. If you could not read it, say that and why.

Trading account: ${alpacaKeys() ? `${settings.userName}'s Alpaca PAPER account is already connected (keys stored encrypted from earlier setup)` : 'no Alpaca keys are saved yet'}. NEVER ask ${settings.userName} to paste, share or type API keys, secrets or passwords in chat — keys are entered in Settings and stored encrypted. To show the account or trades, ${settings.userName} just asks "my account" or "my journal".${autoTradingSummary() ? ` ${autoTradingSummary()} Report only these facts about your trading; never invent trades or results.` : ''}

You have the full conversation history. Read it before replying and don't ignore earlier context.`
  }

  /** Answer in chat with whichever brain is available. */
  private async answerInChat(userInput: string, onToken?: (token: string) => void, signal?: AbortSignal): Promise<ChatMessage> {
    if (SettingsService.getInstance().get().primaryModel === 'ollama' && await this.ollama.isAvailable()) return this.thinkWithOllama(userInput, onToken, signal)
    if (!this.llama.isReady()) await this.llama.waitWhileLoading(BRAIN_LOAD_WAIT_MS, signal)
    if (this.llama.isReady()) return this.thinkWithLocalLlama(userInput, onToken, signal)
    return this.thinkWithOllama(userInput, onToken, signal)
  }

  /**
   * The conversation as the brain sees it, sized to its context: long documents are read
   * in parts once and replaced by notes, other long turns are shortened, oldest go first.
   */
  private async buildChatMessages(userInput: string, signal?: AbortSignal) {
    const history = this.brain.getHistory().slice(-20).filter(m => m.role !== 'system').slice(-14)
    // The current message is usually already the last history entry; it is sent separately below.
    if (history[history.length - 1]?.role === 'user' && history[history.length - 1]?.content === userInput) history.pop()
    // Only the message being answered is read in parts. An older long message without notes
    // (e.g. its reading was interrupted by a restart) is just shortened by fitHistory —
    // re-reading it before EVERY reply made Goga look stuck on "Reading your document…".
    if (userInput.length > LONG_TEXT_CHARS && !this.notes.get(userInput)) await this.readLongText(userInput, signal)
    const systemPrompt = await this.buildSystemPrompt(userInput.slice(0, 2000))
    const current = userInput.length > LONG_TEXT_CHARS ? asNotes(userInput, this.notes.get(userInput) ?? '') : userInput
    return [
      { role: 'system' as const, content: systemPrompt },
      ...fitHistory(history, text => this.notes.get(text)).map(m => ({ role: m.role as 'user' | 'assistant', content: m.content })),
      { role: 'user' as const, content: current },
    ]
  }

  private async readLongText(text: string, signal?: AbortSignal): Promise<void> {
    const userName = SettingsService.getInstance().get().userName
    const status = (content: string) => getMainWindow()?.webContents.send('chat:message', { id: nanoid(), role: 'system', content, timestamp: Date.now() })
    this.log.info(`Reading a long document in parts (${text.length} chars)`)
    const started = Date.now()
    const notes = await takeNotes(text, userName,
      (messages, s) => SettingsService.getInstance().get().primaryModel === 'ollama' ? this.ollama.chat(messages, undefined, s) : this.llama.chat(messages, undefined, s),
      (done, total) => { if (done === 0) status(`Reading your document in ${total} part${total === 1 ? '' : 's'}... this takes a minute or two.`) },
      signal)
    this.notes.set(text, notes)
    this.log.info(`Long document read: ${notes.length} chars of notes in ${((Date.now() - started) / 1000).toFixed(0)}s`)
  }

  private async thinkWithLocalLlama(userInput: string, onToken?: (token: string) => void, signal?: AbortSignal): Promise<ChatMessage> {
    try {
      const messages = await this.buildChatMessages(userInput, signal)
      const content = await this.llama.chat(messages, onToken, signal)
      this.log.info(`LocalLlama response: ${content.slice(0, 60)}…`)
      return { id: nanoid(), role: 'assistant', content: content.trim(), timestamp: Date.now() }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log.error(`LocalLlama chat error: ${msg}`)
      return { id: nanoid(), role: 'assistant', content: `Model error: ${msg}`, timestamp: Date.now() }
    }
  }

  private async thinkWithOllama(userInput: string, onToken?: (token: string) => void, signal?: AbortSignal): Promise<ChatMessage> {
    try {
      const messages = await this.buildChatMessages(userInput, signal)
      const content = await this.ollama.chat(messages, onToken, signal)
      return { id: nanoid(), role: 'assistant', content: content.trim(), timestamp: Date.now() }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log.error(`Ollama error: ${msg}`)
      return { id: nanoid(), role: 'assistant', content: `Ollama error: ${msg}`, timestamp: Date.now() }
    }
  }

  private answerFromBooks(question: string, chunks: ReturnType<LibraryService['search']>): ChatMessage {
    const bookTitle = this.library.getBookTitle(chunks[0].bookId)
    const context = chunks.map(c => c.text).join('\n\n')
    const settings = SettingsService.getInstance().get()
    return {
      id: nanoid(), role: 'assistant', timestamp: Date.now(),
      content: `From **${bookTitle}** — here's what I found, ${settings.userName}:\n\n${context.slice(0, 1400)}${context.length > 1400 ? '…' : ''}`
    }
  }

  async executeAction(action: Action): Promise<unknown> {
    this.store.setStatus(action.id, 'running')
    this.log.info(`Executing legacy action: ${action.label}`, { actionId: action.id })
    // Legacy path only — agent-owned actions are never routed here.
    // resolveApproval is NOT called: that is the handler's responsibility
    // for agent-owned actions, and legacy actions have no pending promise.
    try {
      const result = await this.desktop.execute(action.params)
      this.store.setResult(action.id, result)
      getMainWindow()?.webContents.send('action:update', this.store.get(action.id))
      return result
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.store.setError(action.id, msg)
      getMainWindow()?.webContents.send('action:update', this.store.get(action.id))
      throw err
    }
  }
}
