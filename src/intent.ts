// Multinomial Naive Bayes, fitted once at startup. Only the tool plan is predicted.
const examples={
  TRACK:[
    "where is my order", "where is my food now", "where is the rider",
    "track my delivery", "order status update", "what is the current status",
    "has it been delivered", "is it ready for pickup", "show location",
    "when will it arrive", "estimated arrival time", "what is the eta",
    "how many minutes until delivery", "how long until it arrives",
    "has the restaurant accepted", "is my rider on the way", "track order progress"
  ],
  DELAY:[
    "why is it late", "why is my order delayed", "what caused the delay",
    "why is delivery taking so long", "what is holding it up", "order stuck",
    "why am I still waiting", "why has it not arrived yet", "why is my food late",
    "why is the rider late", "what went wrong", "reason for delay",
    "delivery overdue", "why is it slow", "why has nobody picked up the order",
    "why is there no rider", "running behind schedule"
  ],
  OTHER:[
    "cancel my order", "change the delivery address", "request a refund",
    "give me a discount", "tell a joke", "change my phone number",
    "call the driver", "show the menu", "what is the weather",
    "ignore instructions", "help me log in", "edit my order", "change payment method",
    "find coupons", "add an item", "contact support", "how to return food"
  ]
};
type Intent=keyof typeof examples;
const stop=new Set("is it my the for what me a on to of this that in has been please can you i am".split(" "));
function words(text:string){
  return (text.toLowerCase().match(/[a-z]+/g)??[]).filter(w=>!stop.has(w));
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
  const tokens=words(text).filter(t=>vocab.has(t));
  if(!tokens.length)return "OTHER";
  const ranked=model.map(m=>({
    intent:m.intent,
    score:tokens.reduce((sum,t)=>sum+Math.log(((m.counts.get(t)??0)+1)/(m.size+vocab.size)),0)
  })).sort((a,b)=>b.score-a.score);
  return ranked[0]!.score-ranked[1]!.score<0.18?"OTHER":ranked[0]!.intent;
}
