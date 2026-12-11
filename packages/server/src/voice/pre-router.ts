/**
 * A small router with no model in it, for the few spoken requests that a model of a few billion parameters does not pick a tool
 * for reliably. Measured on 2026-11-17 with two 4B models on an RTX 5070: a Portuguese "what is the status of the tasks" never
 * reached `list_tasks`, and "remind me what the Liverpool project is about" never reached `recall`, with seven tools as well as
 * with nineteen. They are recognised here, in English, Portuguese and Spanish, and the tool is run before the model answers.
 *
 * Pure: the words in, a decision out. Nothing here changes anything. A request to cancel is only recognised (the call asks
 * "cancel it?" before anything is done, see talker.ts); the rest is reading.
 */

import { collapseSpelledLetters } from "./normalize.js";

export type RouteToolCall = {
  tool: "list_tasks" | "task_status" | "recall" | "control_app";
  args: Record<string, string>;
};

export type Route =
  | { kind: "none" }
  /** Run this tool now, and give the model what it says. */
  | ({ kind: "run" } & RouteToolCall)
  /** Run multiple read-only tools in sequence before the model answers (e.g. project lookup + orchestrator status). */
  | { kind: "run_many"; calls: RouteToolCall[] }
  /** The person asks to cancel a task: `ref` is what they called it, or "last". */
  | { kind: "cancel"; ref: string }
  /** The person answers the question that was asked before a cancellation. */
  | { kind: "answer"; yes: boolean };

/** Longer requests are not routed: they are more than one thing, and the model is better placed to tell which. */
const MAX_WORDS = 25;

/** Lower case, no accents, no punctuation: what ASR writes and what a keyboard writes read the same. */
export function foldText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const NOISE = new Set(
  (
    "the that this those these my our a an please now just it one of on for about with me to and task tasks job jobs proposal proposals request requests change changes last latest current running active " +
    "o os as um uma essa esse esta este aquela aquele isso aquilo minha meu dessa desse da do de das dos na no em por favor agora tarefa tarefas trabalho trabalhos proposta propostas pedido pedidos mudanca alteracao " +
    "el la los las un una esa ese eso esto mi mis del al ahora tarea tareas trabajo propuesta propuestas solicitud cambio ultima ultimo actual"
  ).split(" "),
);

/** The words of a name without the filler at either end ("the auth refactor task" is "auth refactor"); the words inside it are kept. */
function trimNoise(text: string): string {
  const words = text.split(" ").filter((w) => w !== "");
  let from = 0;
  let to = words.length;
  while (from < to && NOISE.has(words[from] as string)) from += 1;
  while (to > from && NOISE.has(words[to - 1] as string)) to -= 1;
  return words.slice(from, to).join(" ");
}

/** What the person called a task; "last" when they called it nothing ("that task"). */
function refOf(rest: string): string {
  return trimNoise(rest) || "last";
}

const TASK_NOUN = /\b(?:tasks?|jobs?|proposals?|requests?|changes?|tarefas?|trabalhos?|propostas?|pedidos?|mudancas?|alteracoes?|tareas?|trabajos?|propuestas?|solicitud(?:es)?|cambios?)\b/;
const PLURAL_TASKS = /\b(?:tasks|jobs|proposals|tarefas|trabalhos|propostas|tareas|trabajos|propuestas)\b/;

// ---------------------------------------------------------------------------------------------------------------------
// Cancelling: the request, and the answer to the question that follows it.

const LEAD_IN =
  "(?:(?:please|ok|okay|hey|well|so|then|now|just|can you|could you|would you|will you|go ahead and|i want you to|i need you to|por favor|pode|poderia|voce pode|voce poderia|vc pode|entao|ai|olha|quero que voce|preciso que voce|puedes|podrias|quiero que|necesito que|entonces|oye)\\s+)*";
const CANCEL = new RegExp(
  `^${LEAD_IN}(?:cancel|stop|abort|kill|scrap|cancela|cancele|cancelar|pare|parar|aborta|aborte|abortar|interrompe|interrompa|interromper|detener|deten|detente)\\s+(.+)$`,
);
const YES = /^(?:yes|yeah|yep|yup|sure|ok|okay|do it|go ahead|please do|confirm|confirmed|cancel it|thats right|correct|affirmative|absolutely|sim|pode|pode sim|claro|isso mesmo|isso|confirmo|confirmado|cancela|cancele|manda ver|positivo|si|vale|claro que si|adelante|hazlo|dale|correcto)\b/;
const NO = /^(?:no|nope|nah|dont|do not|never mind|nevermind|keep it|leave it|stop|wait|nao|nada|deixa|deixa pra la|esquece|melhor nao|mantenha|mantem|dejalo|olvidalo|mejor no)\b/;

// ---------------------------------------------------------------------------------------------------------------------
// Looking at the tasks.

/** "How is X going": X is a task unless it is a way of asking after the person. */
const HOW_GREETING = new Set(["it", "you", "u", "ya", "yall", "things", "everything", "everyone", "life", "work", "your day", "the day", "your family", "your weekend"]);
const TASKY = /\b(?:isso|isto|aquilo|essa|esse|aquela|aquele|tarefa|tarefas|pesquisa|busca|trabalho|projeto|pedido|proposta|analise|relatorio|resumo|eso|esto|esa|ese|aquello|tarea|tareas|busqueda|investigacion|proyecto|propuesta|analisis|informe)\b/;

const LIST_DONE: RegExp[] = [
  /^(?:what|which|any|anything)\b.*\b(?:finished|completed|done)\b/,
  /^(?:o que|quais|alguma|algo)\b.*\b(?:terminou|acabou|finalizou|concluiu|ficou pronto|pronta)\b/,
  /^(?:que|cuales|alguna|algo)\b.*\b(?:termino|acabo|finalizo|esta listo)\b/,
];

/** A sentence that opens with a question or a request (after the usual politeness), so that "I want that task to..." is not one. */
const lead = (pattern: string): RegExp => new RegExp(`^${LEAD_IN}${pattern}`);

const LIST_ACTIVE: RegExp[] = [
  // English
  lead("(?:whats|what is|what are|which|show|list|give me|tell me|any|how many|do i have)\\b.*\\b(?:tasks?|jobs?|proposals?)\\b"),
  /\b(?:status|progress|updates?|news)\b.*\b(?:tasks?|jobs?|everything|background)\b/,
  /\bwhat(?:s| is| are)?\s+(?:the\s+)?(?:status|progress)\b/,
  /\bwhat(?:s| is| are)\b.*\b(?:running|pending|in progress|going on|queued)\b/,
  /\bwhat\s+(?:are|have)\s+you\s+(?:been\s+)?(?:working on|doing|up to)\b/,
  // Portuguese
  /\b(?:status|andamento|progresso|situacao|estado|novidades?|atualizacoes?|atualizacao)\b.*\b(?:tarefas?|trabalhos?|pedidos?|propostas?|tudo)\b/,
  lead("(?:quais|que|qual|quantas|lista|listar|liste|mostra|mostrar|mostre|me mostra|me mostre|me diz|me diga|me fala)\\b.*\\b(?:tarefas?|trabalhos?)\\b"),
  /\bo que (?:voce|vc|tu)\s+(?:esta|ta|anda|estava)\s+(?:fazendo|rodando|trabalhando)\b/,
  /\bo que (?:esta|ta|anda) (?:rodando|acontecendo|pendente|em andamento)\b/,
  /\bcomo (?:esta|estao|ta|tao|anda|andam|vai|vao)\b.*\btarefas?\b/,
  // Spanish
  /\b(?:estado|estatus|progreso|avance|situacion|novedades?)\b.*\b(?:tareas?|trabajos?|todo)\b/,
  lead("(?:que|cuales|cuantas|lista|listar|muestra|muestrame|dime|enumera)\\b.*\\btareas?\\b"),
  /\bque (?:estas|estan|andas|has estado) (?:haciendo|ejecutando|trabajando)\b/,
  /\bque (?:esta|hay) (?:corriendo|pendiente|en curso|pasando)\b/,
  /\bcomo (?:va|van|esta|estan|anda|andan)\b.*\btareas?\b/,
];

/** The task is named in the sentence: [pattern, what the name must also look like]. */
const NAMED: Array<[RegExp, "greeting" | "tasky" | "any"]> = [
  [/\bhow(?:s| is| are| was)\s+(.+?)\s+(?:going|coming along|coming|progressing|shaping up|doing)\b/, "greeting"],
  [/\b(?:status|progress|update|news)\s+(?:of|on|about|with|for)\s+(.+)$/, "any"],
  [/\bcomo\s+(?:esta|estao|ta|tao|anda|andam|vai|vao)\s+(.+?)(?:\s+(?:indo|andando|ficando))?$/, "tasky"],
  [/\bcomo\s+(?:va|van|esta|estan|anda|andan)\s+(.+)$/, "tasky"],
  [/\b(?:status|andamento|progresso|estado|progreso|avance)\s+(?:d[aeo]s?|sobre|com|de la|del|de)\s+(.+)$/, "any"],
];

/** A short question about the task just talked of, with nothing said of which: "is it done", "ja terminou". */
const BARE_STATUS = /^(?:(?:is|has|did)\s+(?:it|that|this)\s+(?:done|finished|finish|complete|completed|ready|work)|(?:ja\s+)?(?:terminou|acabou|ficou pronto|concluiu)(?:\s+(?:isso|aquilo))?|(?:ya\s+)?(?:termino|acabo|esta listo))$/;

function subjectRoute(subject: string): Route {
  const name = trimNoise(subject);
  if (name !== "") return { kind: "run", tool: "task_status", args: { id: name } };
  return PLURAL_TASKS.test(subject) ? { kind: "run", tool: "list_tasks", args: { filter: "active" } } : { kind: "run", tool: "task_status", args: { id: "last" } };
}

// ---------------------------------------------------------------------------------------------------------------------
// Questions about the person's own things: ask the notes first, so that the answer is theirs or "I do not know".

// "Remind me to call mom" sets a reminder: it is work for the model and its tools. Only a question is a recall.
const RECALL: RegExp[] = [
  // English
  /\bremind me (?:what|where|who|which|how|why|if|whether)\b/,
  /\bwhat did (?:i|we) (?:say|tell you|mention|write|decide|agree|discuss|talk about|note|conclude)\b/,
  /\bdo you (?:remember|recall)\b/,
  /\bwhat do you (?:know|remember|recall) about\b/,
  /\b(?:did|have) i (?:ever )?(?:tell|told|mention|mentioned|say|said)\b/,
  /\bwhere did i (?:put|save|leave|store|note|write)\b/,
  /\bwhat(?:s| is| was| were| are) (?:my|our)\b/,
  // Portuguese
  /\bme lembr(?:a|e|ar|em) (?:o que|do que|qual|quais|quem|onde|sobre)\b/,
  /\bo que (?:eu|a gente|nos|ele|ela) (?:disse|falei|falou|comentei|combinei|combinamos|decidi|decidimos|conversamos|pedi|contei|anotei|escrevi|tinha dito|tinhamos combinado)\b/,
  /\b(?:voce|vc|tu) (?:se )?lembra\b/,
  /(?<!\bme )\blembra (?:do|da|quando|onde)\b/,
  /\bo que (?:voce|vc|tu) (?:sabe|lembra) (?:sobre|de|do|da)\b/,
  /\bonde (?:eu )?(?:coloquei|guardei|salvei|deixei|anotei)\b/,
  /\beu (?:te )?(?:disse|falei|contei) (?:sobre|que)\b/,
  // Spanish
  /\b(?:recuerdame|me recuerdas) (?:cual|cuales|quien|donde|sobre)\b/,
  /\bque (?:te )?(?:dije|comente|mencione|escribi|decidi|dijimos|decidimos|acordamos|hablamos|quedamos)\b/,
  /\bte (?:acuerdas|recuerdas)\b/,
  /\b(?:recuerdas|te acuerdas) (?:de|que|cuando|donde|lo que)\b/,
  /\bque (?:sabes|recuerdas) (?:de|sobre|acerca)\b/,
  /\bdonde (?:puse|guarde|deje|anote)\b/,
];

const PROJECT_OPEN_NAMED: RegExp[] = [
  /\b(?:open|switch to|go to|abrir|abre|muda para|ir para|cambia a)\s+(?:the\s+|my\s+|a\s+|o\s+|el\s+)?(?:project|folder|repo|projeto|pasta|proyecto|carpeta)(?:\s+(?:named|called|name|chamado|chamada|llamado|llamada))?\s+([a-z0-9][a-z0-9 _-]{1,60})$/,
];

const PROJECT_FIND_NAMED: RegExp[] = [
  /\b(?:find|locate|search|look for|see|check)\s+(?:the\s+|my\s+|a\s+)?(?:project|folder|repo|projeto|pasta|proyecto|carpeta)(?:\s+(?:named|called|name|chamado|chamada|llamado|llamada))?\s+([a-z0-9][a-z0-9 _-]{1,80})$/,
  /\b(?:do you (?:have|see|find)|can(?:t| not)? you (?:find|see)|is there|where is|wheres|onde esta|donde esta|voce (?:acha|encontra|ve)|consegue (?:achar|encontrar|ver))\s+(?:the\s+|my\s+|a\s+|o\s+|um\s+|el\s+|un\s+)?(?:project|folder|projeto|proyecto)(?:\s+(?:named|called|name|chamado|chamada|llamado|llamada))?\s+([a-z0-9][a-z0-9 _-]{1,80})$/,
];

const LIST_PROJECTS_RE: RegExp[] = [
  /^(?:(?:what|which)(?:\s+are)?|list|show|show me|tell me|give me)\s+(?:all\s+)?(?:the\s+|my\s+|our\s+)?projects\b/,
  /^(?:quais|mostra|mostre|lista|liste)\s+(?:sao\s+)?(?:os\s+|meus\s+)?projetos\b/,
  /^(?:cuales|muestra|lista)\s+(?:son\s+)?(?:los\s+|mis\s+)?proyectos\b/,
];

const ORCHESTRATOR_STATUS_RE =
  /\b(?:orchestrator|orquestrador|orquestador)\b.*\b(?:status|run|runs|fail|failed|error|errors|parsing|issue|issues|problem|problems|stall|stalled|timeout|stuck|wave|waves|artifact|artifacts|progress|going|happened|estado|andamento|erro|erros|falhou|fallo|problema|problemas)\b|\b(?:status|progress|what happened|how is|como esta|como va)\b.*\b(?:orchestrator|orquestrador|orquestador)\b/;

const SPELLED_FOLLOWUP_RE =
  /^(?:(?:it is|its|that is|thats|name is|its called|e|se escreve|se escribe)\s+)?(?:spelled|spelling|soletra(?:do|da)?|deletrea(?:do|da)?)\s+([a-z0-9][a-z0-9_-]{2,40})$/;

const GPU_STATUS_RE =
  /\b(?:check|show|what(?:\s+is|s)?|how(?:\s+is|s)?|list|get|ver|mostra|mostrar|checa|verifica)\b.*\b(?:gpus?|vram|nvidia|graphics card|placa de video)\b|\b(?:gpu|vram)\s+(?:status|usage|memory|temp|temperature|load)\b/;

const PROCESS_LIST_RE =
  /\b(?:show|list|check|what|which|find|mostra|listar|quais)\b.*\b(?:active\s+|running\s+)?(?:processes?|processos?|procesos?)(?:\s+(?:running|matching|named|called|for|with|like|de|com|con)\s+([a-z0-9._-]{2,40}))?$/;

function cleanExtractedProjectName(raw: string): string {
  // Trim trailing clauses such as "with rosalva", "spelled rosalva", "or its orchestrator parsing issues", "please"
  let cleaned = raw
    .replace(/\b(?:or|and|with|spelled|spelling|about|its|whose|having|that|which|on|in|for)\b.*$/i, "")
    .replace(/\b(?:please|now|for me|por favor|agora|ahora)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    cleaned = raw.replace(/\b(?:please|now|for me|por favor|agora|ahora)\b/g, "").trim();
  }
  return cleaned;
}

function matchProjectLookup(folded: string): { action: "open_project" | "find_project"; target: string } | null {
  for (const re of PROJECT_OPEN_NAMED) {
    const m = re.exec(folded);
    if (m?.[1]) {
      const target = cleanExtractedProjectName(m[1]);
      if (target) return { action: "open_project", target };
    }
  }
  for (const re of PROJECT_FIND_NAMED) {
    const m = re.exec(folded);
    if (m?.[1]) {
      const target = cleanExtractedProjectName(m[1]);
      if (target) return { action: "find_project", target };
    }
  }
  return null;
}

const THREAD_NOUN = /\b(?:threads?|treads?|hilos?|conversas?)\b/;
const DEICTIC_SESSION_NOUN =
  /\b(?:this|that|current|the current|open|the open|focused|essa|esta|esse|este|ese)\s+(?:thread|tread|chat|conversation|session|conversa|sessao|hilo|sesion)\b/;

function mentionsThread(folded: string): boolean {
  return THREAD_NOUN.test(folded) || DEICTIC_SESSION_NOUN.test(folded);
}

const PLURAL_THREAD_NOUN = /\b(?:threads|treads|hilos|conversas)\b/;
const DEICTIC_THREAD_MOD = /\b(?:this|current|the current|open|the open|focused|essa|esta|esse|este|ese)\b/;

const LIST_THREADS_RUNNING_RE: RegExp[] = [
  /\b(?:what|which|show|list|tell me|check|any|how many|quais|que|mostra|mostre|lista|liste|cuales|muestra)\b.*\b(?:running|active|ongoing|working|rodando|ativas?|em andamento|corriendo|activos?|en curso)\s+(?:threads|treads|hilos|conversas)\b/,
  /\b(?:what|which|any|how many|quais|que|cuales)\s+(?:threads?|treads?|hilos?|conversas?)\s+(?:are|is|estao|esta|estan)\s+(?:currently\s+)?(?:running|active|ongoing|working|in progress|rodando|ativas?|em andamento|corriendo|activos?|en curso)\b/,
  /\b(?:is|are)\s+any\s+(?:threads?|treads?|hilos?|conversas?)\s+(?:currently\s+|still\s+)?(?:running|active|ongoing|working|in progress)\b/,
  /\b(?:show|list|show me|tell me|give me|mostra|mostre|lista|liste|muestra)\s+(?:all\s+)?(?:the\s+|my\s+)?(?:threads|treads|hilos|conversas)\s+(?:that are\s+)?(?:currently\s+)?(?:running|active|ongoing|working|in progress|rodando|ativas?|em andamento|corriendo|activos?|en curso)\b/,
];

const LIST_THREADS_WAITING_RE: RegExp[] = [
  /\b(?:what|which|any|how many|quais|que|cuales)\s+(?:threads?|treads?|hilos?|conversas?)\s+(?:are|is|estao|esta|estan)?\s*(?:waiting|blocked|need(?:s|ing)?\s+(?:me|approval|input|attention)|esperando|aguardando|bloquead[oa]s?)\b/,
  /\b(?:is|are)\s+any\s+(?:threads?|treads?|hilos?|conversas?)\s+(?:currently\s+)?(?:waiting|blocked|need(?:ing)?\s+(?:me|approval|input|attention))\b/,
  /\b(?:show|list|show me|tell me|give me|mostra|mostre|lista|liste|muestra)\s+(?:all\s+)?(?:the\s+|my\s+)?(?:waiting|blocked)\s+(?:threads|treads|hilos|conversas)\b/,
  /\b(?:show|list|show me|tell me|give me|mostra|mostre|lista|liste|muestra)\s+(?:all\s+)?(?:the\s+|my\s+)?(?:threads|treads|hilos|conversas)\s+(?:that are\s+)?(?:waiting|blocked|need(?:ing)?\s+(?:me|approval|input|attention)|esperando|aguardando|bloquead[oa]s?)\b/,
];

const LIST_THREADS_ALL_RE: RegExp[] = [
  lead("(?:what|which|show|list|show me|tell me|give me|quais|mostra|mostre|lista|liste|cuales|muestra)\\b.*\\b(?:threads|treads|hilos|conversas)\\b"),
];

const READ_DEICTIC_THREAD_RE: RegExp[] = [
  /\b(?:what(?:'s|s| is)?|tell me what|tell me about|check what|see what|show me what|how(?:'s|s| is)?|is|was|has|did|check if|see if)\b.*\b(?:this|the current|current|the open|open|focused)\s+(?:thread|tread|chat|conversation|session)\b/,
  /\b(?:check|inspect|read|summarize|explain|describe|tell me about|status of|progress of|update on)\s+(?:this|the current|current|the open|open|focused)\s+(?:thread|tread|chat|conversation|session)\b/,
  /\b(?:o que|como|qual o status|qual o andamento|ve|veja|checa|le|leia|inspeciona)\b.*\b(?:essa|esta|esse|este)\s+(?:thread|tread|conversa|sessao|chat)\b/,
  /\b(?:que esta haciendo|como va|como esta|estado de|revisa|lee|inspecciona)\b.*\b(?:este|ese)\s+(?:hilo|thread|tread|chat|sesion)\b/,
];

const THREAD_STATUS_PREDICATE =
  /(?:still\s+|already\s+|currently\s+)?(?:running|working|ongoing|active|busy|doing|going|happening|stuck|hung|frozen|blocked|stalled|waiting|paused|idle|done|finish(?:ed)?|complet(?:e|ed)|fail(?:ed|ing)?|crash(?:ed)?|error(?:ed|ing)?|stop(?:ped)?|succeed(?:ed)?|ready|ok|okay|alive|progress(?:ing)?|need(?:s|ing)?\s+(?:me|approval|input|attention|permission|anything)|say(?:ing)?|said|produce[ds]?|output|found|find|mention(?:ed)?|answer(?:ed)?)\b/;

/** Double-qualified references with both a pre-thread name and post-thread model/topic qualifier (e.g. "is the router thread using qwen4 stuck?"). */
const READ_DOUBLE_QUALIFIED_THREAD_RE = new RegExp(
  `\\b(?:what(?:'s|s| is| are| did| has)?|how(?:'s|s| is)?|tell me (?:what|about)|check(?: if| whether)?|see(?: if| whether)?|inspect|read|summarize|explain|describe|is|was|has|did|does)\\s+(?:the\\s+|that\\s+|this\\s+|current\\s+|open\\s+)?((?:other\\s+)?[a-z0-9][a-z0-9 ._-]{0,40}?)\\s+(?:thread|tread)\\s+(?:using|with|running|on|about|for)\\s+(?:the\\s+)?([a-z0-9][a-z0-9 ._-]{1,50}?)(?:\\s+model)?(?:\\s+(?:(?:is|was|has|did)\\s+)?${THREAD_STATUS_PREDICATE.source}|\\s+(?:up to|at|right now|now|yet)|$)`,
);

const READ_QUALIFIED_THREAD_RE: RegExp[] = [
  // "what is this thread using the qwen4 model doing", "is the thread using qwen4 stuck?", "did the thread about the router finish?"
  /\b(?:this|the|that|current|open)\s+(?:thread|tread)\s+(?:using|with|running|on|about|for)\s+(?:the\s+)?([a-z0-9][a-z0-9 ._-]{1,50}?)(?:\s+model)?(?:\s+(?:(?:is|was|has|did)\s+)?(?:still\s+|already\s+|currently\s+)?(?:doing|working|running|saying|up to|at|right now|now|done|finish(?:ed)?|complet(?:e|ed)|stuck|hung|blocked|waiting|fail(?:ed|ing)?|crashed|idle|stopped|happening|yet)|$)/,
  // Yes/no status questions about a named/qualified thread:
  // "is the qwen4 thread stuck?", "did the router thread finish?", "has the router thread finished?", "is the qwen4 thread waiting for approval?"
  new RegExp(
    `\\b(?:is|was|has|did|does|(?:check|see)\\s+(?:if|whether))\\s+(?:the\\s+|that\\s+|this\\s+|current\\s+|open\\s+)?((?:other\\s+)?[a-z0-9][a-z0-9 ._-]{1,50}?)\\s+(?:thread|tread)\\s+(?:(?:is|was|has|did)\\s+)?${THREAD_STATUS_PREDICATE.source}`,
  ),
  // "what is happening in the router thread?", "what's going on in the router thread?", "tell me about the router thread", "check/read/inspect/what is the X thread doing"
  /\b(?:what happened (?:in|to|with)|what(?:'s|s| is| are| did| has)?|how(?:'s|s| is)?|tell me (?:what|about)|check|inspect|read|summarize|explain|describe|status of|progress of|update on)\s+(?:the\s+|that\s+|this\s+|current\s+|open\s+)?((?:other\s+)?[a-z0-9][a-z0-9 ._-]{1,50}?)\s+(?:thread|tread)\b/,
  // "read/inspect/check thread X"
  /\b(?:check|inspect|read|summarize|explain|describe|status of|progress of|update on)\s+(?:thread|tread)\s+([a-z0-9][a-z0-9 ._-]{1,50})$/,
];

const READ_BARE_SINGULAR_THREAD_RE = new RegExp(
  `\\b(?:what(?:'s|s| is)?|how(?:'s|s| is)?|is|was|has|did|check(?: if| whether)?|see(?: if| whether)?)\\b.*\\bthe\\s+(?:thread|tread)\\b.*\\b${THREAD_STATUS_PREDICATE.source}|\\b(?:what(?:'s|s| is)?\\s+(?:happening|going on)|what happened)\\s+(?:in|with|to)\\s+the\\s+(?:thread|tread)\\b`,
);

const NON_TARGET_WORDS = new Set([
  "this", "that", "the", "a", "an", "any", "some", "every", "all", "no",
  "current", "currently", "open", "focused", "my", "our",
  "on", "in", "at", "to", "for", "of", "with", "about", "it", "here", "right", "now", "still", "yet",
  "if", "whether", "already", "happening", "happened", "going", "doing", "se", "si",
  "status", "progress", "update", "updates", "news", "latest", "state", "situation", "summary", "you", "we", "up",
]);

const PROJECT_STOP_WORDS = new Set([
  "thread", "tread", "threads", "treads", "chat", "session", "conversation", "conversa", "hilo",
  "other", "another", "progress", "approval", "input", "background", "loop", "error", "errors",
  "trouble", "queue", "detail", "details", "particular", "it", "this", "that", "a", "an",
  "doing", "going", "working", "running", "saying", "happening", "now", "right", "still", "already", "yet",
  "is", "are", "was", "were", "waiting", "done", "finish", "finished", "complete", "completed",
  "stuck", "blocked", "fail", "failed", "failing", "idle", "stopped",
]);

function cleanThreadTarget(rawTarget: string): string {
  return rawTarget
    .replace(/\b(?:going on|up with|up to)\b/g, " ")
    .replace(
      /\b(?:is|are|was|were|has|have|had|did|does|do|been|doing|going|happening|happened|working|saying|right now|now|still|already|yet|please|model|modelo|currently|the|a|an|that|this|in|on|at|to|for|of|with|about|if|whether|stuck|blocked|waiting|done|finish|finished|complete|completed|failed|failing|status|progress|update|updates|news|latest|state|situation|summary|you|we|it|up|andamento|progresso|situacao|estado|novidades|avance|resumo|resumen|acontecendo|pasando)\b/g,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
}

function extractProjectClause(folded: string): { project: string; withoutProject: string } | null {
  const re =
    /(?<!\b(?:stuck|caught|trapped|blocked|hung|frozen|waiting|failed|failing|error)\s+)\b(?:in|from|no|na|en)\s+(?:the\s+)?(?:project\s+|folder\s+|projeto\s+|proyecto\s+)?([a-z0-9][a-z0-9._:-]{0,40}(?:\s+[a-z0-9][a-z0-9._:-]{0,30}){0,2}?)(?:\s+(?:project|folder|repo|projeto|pasta|proyecto|carpeta))?(?=\s+(?:doing|going|working|running|saying|happening|now|right|still|already|yet|is|are|was|were|waiting|done|finish(?:ed)?|complet(?:e|ed)|stuck|blocked|fail(?:ed|ing)?|idle|stopped)\b|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(folded)) !== null) {
    const candidate = (m[1] ?? "").trim();
    if (!candidate) continue;
    const words = candidate.split(/\s+/);
    if (words.some((w) => PROJECT_STOP_WORDS.has(w))) continue;
    if (NON_TARGET_WORDS.has(candidate) || NON_TARGET_WORDS.has(words[0]!)) continue;
    const withoutProject = `${folded.slice(0, m.index)} ${folded.slice(m.index + m[0].length)}`.replace(/\s+/g, " ").trim();
    return { project: candidate, withoutProject };
  }
  return null;
}

function matchThreadRoute(folded: string): Route | null {
  if (!mentionsThread(folded)) return null;

  const isAnyThreadInventory = /\bany\s+(?:thread|tread|hilo|conversa)\b/.test(folded);
  const isSingularSpecificQuestion =
    !PLURAL_THREAD_NOUN.test(folded) &&
    !isAnyThreadInventory &&
    (DEICTIC_THREAD_MOD.test(folded) ||
      /\b(?:doing|working on|saying|up to|happened|happening|going on|waiting for|stuck|hung|blocked|finish(?:ed)?|done|fail(?:ed|ing)?|still running)\b/.test(folded));

  // 1. Explicit plural/inventory list queries (never hijack singular deictic/specific questions like "what is this thread working on?")
  if (!isSingularSpecificQuestion) {
    const listProj = extractProjectClause(folded);
    const listArgs = (value: string): Record<string, string> =>
      listProj ? { action: "list_threads", value, project: listProj.project } : { action: "list_threads", value };
    if (LIST_THREADS_RUNNING_RE.some((re) => re.test(folded))) {
      return { kind: "run", tool: "control_app", args: listArgs("running") };
    }
    if (LIST_THREADS_WAITING_RE.some((re) => re.test(folded))) {
      return { kind: "run", tool: "control_app", args: listArgs("waiting") };
    }
    if (LIST_THREADS_ALL_RE.some((re) => re.test(folded))) {
      return { kind: "run", tool: "control_app", args: listArgs("all") };
    }
  }

  // Extract optional trailing/embedded project qualifier (e.g. "what is the router thread in General doing?").
  const projClause = extractProjectClause(folded);
  const queryBase = projClause ? projClause.withoutProject : folded;
  const readArgs = (value: string): Record<string, string> =>
    projClause ? { action: "read_thread", value, project: projClause.project } : { action: "read_thread", value };

  // 2a. Double-qualified thread reference (e.g. "is the router thread using qwen4 stuck?", "did the router thread using qwen4 finish?")
  const doubleMatch = READ_DOUBLE_QUALIFIED_THREAD_RE.exec(queryBase);
  if (doubleMatch?.[1] && doubleMatch?.[2]) {
    const pre = cleanThreadTarget(doubleMatch[1]).replace(/\b(?:running|active|ongoing)\b/g, " ").replace(/\s+/g, " ").trim();
    const post = cleanThreadTarget(doubleMatch[2]).replace(/\b(?:running|active|ongoing)\b/g, " ").replace(/\s+/g, " ").trim();
    if (pre && post && !NON_TARGET_WORDS.has(pre) && !NON_TARGET_WORDS.has(post)) {
      const combined = `${pre} ${post}`;
      const isOther = /\b(?:other|another)\b/.test(combined);
      const ref = !isOther && /\b(?:this|current|open|focused)\b/.test(queryBase) ? `this thread ${combined}` : combined;
      return { kind: "run", tool: "control_app", args: readArgs(ref) };
    }
  }

  // 2b. Specific/qualified thread inspection
  for (const re of READ_QUALIFIED_THREAD_RE) {
    const m = re.exec(queryBase);
    const rawTarget = m?.[1]?.trim();
    if (rawTarget) {
      const target = cleanThreadTarget(rawTarget);
      if (target && !NON_TARGET_WORDS.has(target)) {
        if (/^(?:running|active|ongoing|working)$/.test(target)) {
          return { kind: "run", tool: "control_app", args: readArgs(DEICTIC_THREAD_MOD.test(queryBase) ? "current" : "running") };
        }
        const cleanedTarget = target.replace(/\b(?:running|active|ongoing)\b/g, " ").replace(/\s+/g, " ").trim();
        if (cleanedTarget && !NON_TARGET_WORDS.has(cleanedTarget)) {
          const isOther = /\b(?:other|another)\b/.test(cleanedTarget);
          const ref = !isOther && /\b(?:this|current|open|focused)\b/.test(queryBase) ? `this thread ${cleanedTarget}` : cleanedTarget;
          return { kind: "run", tool: "control_app", args: readArgs(ref) };
        }
      }
    }
  }

  // 3. Project-only thread question (e.g. "what is the thread in General doing?", "what is the thread in amazonia works doing?")
  if (
    projClause &&
    /\b(?:what|how|check|inspect|read|summarize|explain|describe|status|progress|update|doing|working|running|happening|going|done|finish(?:ed)?|stuck|waiting|failed)\b/.test(queryBase)
  ) {
    return { kind: "run", tool: "control_app", args: readArgs("current") };
  }

  // 4. Deictic open/current thread/conversation/session inspection
  if (READ_DEICTIC_THREAD_RE.some((re) => re.test(queryBase))) {
    return { kind: "run", tool: "control_app", args: readArgs("current") };
  }

  // 4b. Singular unqualified "the thread" status question (e.g. "what is the thread stuck on?", "did the thread finish?")
  if (!PLURAL_THREAD_NOUN.test(queryBase) && !isAnyThreadInventory && READ_BARE_SINGULAR_THREAD_RE.test(queryBase)) {
    return { kind: "run", tool: "control_app", args: readArgs("current") };
  }

  // 5. Clipped ASR fallback: "... this thread is doing" / "... this thread working on"
  if (
    /\b(?:this|current|open|essa|esta|este)\s+(?:thread|tread|conversa|hilo|chat|session|conversation)\b.*\b(?:doing|going|working|running|status|progress|happening|done|finished|stuck|blocked|waiting|failed|error|saying|thinking|output|results?|fazendo|rodando|andamento|terminou|acabou|parado|bloquead[oa]|haciendo|corriendo|termino|acabo|detenido)\b/.test(
      queryBase,
    )
  ) {
    return { kind: "run", tool: "control_app", args: readArgs("current") };
  }
  return null;
}

/**
 * What a spoken request is, as far as it can be told without a model. `awaiting` says that the call has just asked whether to
 * cancel a task, so that a "yes" or a "no" is an answer to that and not a new request.
 */
export function routeUtterance(text: string, awaiting = false): Route {
  const expanded = collapseSpelledLetters(text);
  const folded = foldText(expanded);
  if (folded === "") return { kind: "none" };
  const words = folded.split(" ");
  if (awaiting && words.length <= 6) {
    if (NO.test(folded)) return { kind: "answer", yes: false };
    if (YES.test(folded)) return { kind: "answer", yes: true };
  }

  // Thread inspection queries (including slightly longer natural questions about an open/running thread)
  // MUST resolve to thread tools rather than falling through to task_status / list_tasks.
  if (words.length <= 36) {
    const threadRoute = matchThreadRoute(folded);
    if (threadRoute) return threadRoute;
  }

  if (words.length > MAX_WORDS) return { kind: "none" };

  const cancel = CANCEL.exec(folded);
  if (cancel && TASK_NOUN.test(cancel[1] as string)) return { kind: "cancel", ref: refOf(cancel[1] as string) };

  if (LIST_DONE.some((re) => re.test(folded))) return { kind: "run", tool: "list_tasks", args: { filter: "done" } };
  const projLookup = matchProjectLookup(folded);
  const wantsOrchestrator = ORCHESTRATOR_STATUS_RE.test(folded);
  if (projLookup && wantsOrchestrator) {
    return {
      kind: "run_many",
      calls: [
        { tool: "control_app", args: { action: projLookup.action, value: projLookup.target } },
        { tool: "control_app", args: { action: "orchestrator_status" } },
      ],
    };
  }
  if (wantsOrchestrator) {
    return { kind: "run", tool: "control_app", args: { action: "orchestrator_status" } };
  }
  if (GPU_STATUS_RE.test(folded)) {
    return { kind: "run", tool: "control_app", args: { action: "gpu_status" } };
  }
  if (LIST_PROJECTS_RE.some((re) => re.test(folded))) {
    return { kind: "run", tool: "control_app", args: { action: "list_projects" } };
  }
  const procMatch = PROCESS_LIST_RE.exec(folded);
  if (procMatch) {
    const q = procMatch[1]?.trim() ?? "";
    return { kind: "run", tool: "control_app", args: q ? { action: "process_list", value: q } : { action: "process_list" } };
  }
  if (projLookup) {
    return { kind: "run", tool: "control_app", args: { action: projLookup.action, value: projLookup.target } };
  }
  // Never misroute an utterance explicitly talking about threads into background task tools.
  if (!mentionsThread(folded)) {
    for (const [re, needs] of NAMED) {
      const m = re.exec(folded);
      const subject = m?.[1];
      if (subject === undefined) continue;
      if (needs === "greeting" && HOW_GREETING.has(subject)) continue;
      if (needs === "tasky" && !TASKY.test(subject)) continue;
      return subjectRoute(subject);
    }
    if (BARE_STATUS.test(folded)) return { kind: "run", tool: "task_status", args: { id: "last" } };
    if (LIST_ACTIVE.some((re) => re.test(folded))) return { kind: "run", tool: "list_tasks", args: { filter: "active" } };
  }
  if (RECALL.some((re) => re.test(folded))) return { kind: "run", tool: "recall", args: { query: text.trim().slice(0, 400) } };
  if (expanded !== text) {
    const spelled = SPELLED_FOLLOWUP_RE.exec(folded);
    if (spelled?.[1]) {
      return { kind: "run", tool: "control_app", args: { action: "find_project", value: spelled[1] } };
    }
  }
  return { kind: "none" };
}
