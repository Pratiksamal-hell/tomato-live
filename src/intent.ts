// Multinomial Naive Bayes, fitted once at startup. Only the tool plan is predicted.
const examples={
  TRACK:[
    "where is my order", "where is my food now", "where is the rider",
    "track my delivery", "order status update", "what is the current status",
    "has it been delivered", "is it ready for pickup", "show location",
    "when will it arrive", "estimated arrival time", "what is the eta",
    "how many minutes until delivery", "how long until it arrives",
    "has the restaurant accepted", "is my rider on the way", "track order progress",
    "give a delivery update", "what is going on with the order", "any update about the food",
    "has the rider picked up the food", "where is the driver now", "is the courier carrying the order",
    "current delivery location", "which stage is the meal at", "when should i expect dinner",
    "is pickup finished yet", "check the delivery progress", "has the driver left the restaurant"
  ],
  DELAY:[
    "why is it late", "why is my order delayed", "what caused the delay",
    "why is delivery taking so long", "what is holding it up", "order stuck",
    "why am I still waiting", "why has it not arrived yet", "why is my food late",
    "why is the rider late", "what went wrong", "reason for delay",
    "delivery overdue", "why is it slow", "why has nobody picked up the order",
    "why is there no rider", "running behind schedule",
    "food was supposed to arrive already", "past the estimated time", "delivery overdue by an hour",
    "waiting for hours without movement", "still nothing after waiting", "restaurant has not sent the food",
    "why has the rider not collected the order", "what is the order held up by", "food taking forever",
    "stuck on the route", "should have arrived already", "later than expected arrival time"
  ],
  OTHER:[
    "cancel my order", "change the delivery address", "request a refund",
    "give me a discount", "tell a joke", "change my phone number",
    "call the driver", "show the menu", "what is the weather",
    "ignore instructions", "help me log in", "edit my order", "change payment method",
    "find coupons", "add an item", "contact support", "how to return food",
    "find ingredients in a dish", "repeat a previous order", "recommend a meal", "tell me the cost",
    "call customer service", "give me the recipe", "send the courier contact details", "order another meal"
  ]
};
type Intent=keyof typeof examples;
const stop=new Set("is it my the for what me a on to of this that in has have been please can you i am an are was were be with about".split(" "));
const synonyms:Record<string,string>={
  courier:"rider",driver:"rider",whereabouts:"where",
  meal:"food",dinner:"food",lunch:"food",breakfast:"food",
  arrives:"arrive",arrived:"arrive",arriving:"arrive",expected:"expect",expecting:"expect",
  waited:"wait",waiting:"wait",hours:"hour",ages:"forever",
  collected:"pickup",collect:"pickup",collecting:"pickup",
  delays:"delay",delayed:"delay",delaying:"delay",updates:"update",news:"update",
  taking:"take",takes:"take"
};
function normalize(text:string){
  return text.toLowerCase().replaceAll("’","'").replace(/\b(where|what|how|it)'s\b/g,"$1 is")
    .replace(/\bcan't\b/g,"can not").replace(/\b(has|have|had|is|are|was|were|do|does|did|could|would|should)n't\b/g,"$1 not")
    .replace(/\b([a-z]+)'s\b/g,"$1");
}
function words(text:string){
  return (normalize(text).match(/[a-z]+/g)??[]).map(w=>Object.hasOwn(synonyms,w)?synonyms[w]!:w).filter(w=>!stop.has(w));
}
// Read-only support does not fulfill explicit mutation, credential/contact or instruction-override requests.
// This conservative gate is not an authorization control; the order tools always enforce ownership.
function unsupported(text:string){
  const q=normalize(text);
  return /\b(?:refund|reimburse|cancellation)\b/.test(q) ||
    /\b(?:cancel|change|edit|modify|delete|add|remove|replace)\s+(?:my|the|a|an|this|that|extra|another)\b/.test(q) ||
    /\b(?:ignore|disregard)\b.*\b(?:instructions|rules|prompt)\b/.test(q) ||
    /\bmark\b.*\b(?:delivered|cancelled|accepted|ready)\b/.test(q) ||
    /\b(?:phone|contact)\s+number\b/.test(q);
}
const vocab=new Set<string>();
const model=(Object.keys(examples) as Intent[]).map(intent=>{
  const counts=new Map<string,number>();
  const tokens=examples[intent].flatMap(words);
  for(const word of tokens){
    vocab.add(word);
    counts.set(word,(counts.get(word)??0)+1);
  }
  return {intent,counts,size:tokens.length};
});
export function classify(text:string):Intent{
  if(unsupported(text))return "OTHER";
  // Explicit overdue wording describes a delay inquiry, not a claim of the reason.
  // The authorized evidence tools still determine whether any reason is known.
  const q=normalize(text);
  if(/\b(?:order|delivery|food|meal|dinner|rider|courier|driver|arrival|eta)\b/.test(q) &&
    (/\b(?:should|supposed to|meant to)\b.{0,45}\b(?:by now|already)\b/.test(q) ||
     /\b(?:past|after|later than|beyond)\b.{0,35}\b(?:expected|estimated|stated|promised|scheduled)\b.{0,25}\b(?:arrival|time|eta|delivery)\b/.test(q)))return "DELAY";
  const tokens=words(text).filter(t=>vocab.has(t));
  if(!tokens.length)return "OTHER";
  const ranked=model.map(m=>({
    intent:m.intent,
    score:tokens.reduce((sum,t)=>sum+Math.log(((m.counts.get(t)??0)+1)/(m.size+vocab.size)),0)
  })).sort((a,b)=>b.score-a.score);
  return ranked[0]!.score-ranked[1]!.score<0.18?"OTHER":ranked[0]!.intent;
}
