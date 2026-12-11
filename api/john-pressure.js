const TIMEFRAMES=["1m","3m","5m","15m","30m","1h","2h","4h","6h","8h","12h","1d","3d","1w","1M"];
const MS={"1m":60000,"3m":180000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"2h":7200000,"4h":14400000,"6h":21600000,"8h":28800000,"12h":43200000,"1d":86400000,"3d":259200000,"1w":604800000,"1M":2592000000};
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
function send(res,status,body){res.status(status).setHeader("Cache-Control","no-store");res.json(body);}
async function getRows(symbol,tf){
 const now=Date.now(),hosts=["https://api.binance.com","https://data-api.binance.vision"];
 for(const host of hosts){
  try{
   const u=new URL(host+"/api/v3/klines");u.searchParams.set("symbol",symbol);u.searchParams.set("interval",tf);u.searchParams.set("limit","90");
   const r=await fetch(u,{signal:AbortSignal.timeout(2200)});if(!r.ok)throw Error("HTTP "+r.status);const raw=await r.json();
   const rows=raw.filter(k=>Number(k[6])<now).map(k=>({openTime:Number(k[0]),closeTime:Number(k[6]),open:Number(k[1]),high:Number(k[2]),low:Number(k[3]),close:Number(k[4]),volume:Number(k[7])||0,quoteVolume:Number(k[7])||0,takerBuyQuote:Number(k[10])||null}));
   if(rows.length>=12)return {rows,source:host.includes("vision")?"Binance data mirror":"Binance"};
  }catch(_){}
 }
 const map={"1m":"1","3m":"3","5m":"5","15m":"15","30m":"30","1h":"60","2h":"120","4h":"240","6h":"360","8h":"240","12h":"720","1d":"D","3d":"D","1w":"W","1M":"M"};
 const u=new URL("https://api.bybit.com/v5/market/kline");u.searchParams.set("category","spot");u.searchParams.set("symbol",symbol);u.searchParams.set("interval",map[tf]);u.searchParams.set("limit","1000");
 const r=await fetch(u,{signal:AbortSignal.timeout(3200)});if(!r.ok)throw Error("Bybit HTTP "+r.status);const data=await r.json();if(data.retCode!==0||!Array.isArray(data.result?.list))throw Error(data.retMsg||"No Bybit candles");
 let bars=data.result.list.map(k=>({openTime:Number(k[0]),open:Number(k[1]),high:Number(k[2]),low:Number(k[3]),close:Number(k[4]),quoteVolume:Number(k[6])||0,takerBuyQuote:null})).sort((a,b)=>a.openTime-b.openTime);
 if(tf==="8h"||tf==="3d"){const grouped=new Map();for(const b of bars){const bucket=Math.floor(b.openTime/MS[tf])*MS[tf],p=grouped.get(bucket);if(!p)grouped.set(bucket,{...b,openTime:bucket});else{p.high=Math.max(p.high,b.high);p.low=Math.min(p.low,b.low);p.close=b.close;p.quoteVolume+=b.quoteVolume;}}bars=[...grouped.values()].sort((a,b)=>a.openTime-b.openTime);}
 const rows=bars.map(b=>({...b,closeTime:(tf==="1M"?Date.UTC(new Date(b.openTime).getUTCFullYear(),new Date(b.openTime).getUTCMonth()+1,1)-1:b.openTime+MS[tf]-1)})).filter(b=>b.closeTime<now);
 if(rows.length<12)throw Error("Not enough completed candles for "+tf);
 return {rows,source:"Bybit spot fallback"};
}
async function getLiveTradeFlow(symbol,fallback){
 const quoteAsset=symbol.endsWith("USDT")?"USDT":symbol.endsWith("USDC")?"USDC":symbol.endsWith("USD")?"USD":null;
 const unavailable=(exchange,reason)=>({exchange,status:"UNAVAILABLE",recordCount:0,buyAmount:0,sellAmount:0,amountDifference:0,reason});
 if(!quoteAsset)return {...(fallback||{}),isLiveTradeSnapshot:false,exchangeCount:0,exchanges:[unavailable("Binance","Unsupported quote asset"),unavailable("Bybit","Unsupported quote asset"),unavailable("OKX","Unsupported quote asset")],amountSource:"Completed-candle estimate · live exchange sample unavailable for this quote asset"};
 const readJson=async(url,ms=3500)=>{const response=await fetch(url,{signal:AbortSignal.timeout(ms)});if(!response.ok)throw Error("HTTP "+response.status);return response.json();};
 const sumRecords=(exchange,records,shape)=>{
  let buyAmount=0,sellAmount=0,first=Infinity,last=0,count=0;
  for(const t of records){
   const px=Number(shape.price(t)),qty=Number(shape.size(t)),ts=Number(shape.time(t)),side=String(shape.side(t)||"").toLowerCase();
   const quote=px*qty;if(!Number.isFinite(quote)||quote<=0||!["buy","sell"].includes(side))continue;
   if(side==="buy")buyAmount+=quote;else sellAmount+=quote;
   if(Number.isFinite(ts)){first=Math.min(first,ts);last=Math.max(last,ts);}count++;
  }
  if(!count)throw Error("No usable trade records");
  return {exchange,status:"LIVE",recordCount:count,buyAmount,sellAmount,amountDifference:buyAmount-sellAmount,firstTradeAt:new Date(first).toISOString(),lastTradeAt:new Date(last).toISOString()};
 };
 const jobs=[
  (async()=>{
   let trades,source="Binance";
   try{const u=new URL("https://api.binance.com/api/v3/aggTrades");u.searchParams.set("symbol",symbol);u.searchParams.set("limit","1000");trades=await readJson(u.toString(),3000);}
   catch(_){const u=new URL("https://data-api.binance.vision/api/v3/aggTrades");u.searchParams.set("symbol",symbol);u.searchParams.set("limit","1000");trades=await readJson(u.toString(),3000);source="Binance public-data mirror";}
   if(!Array.isArray(trades)||!trades.length)throw Error("No aggregate trade records");
   const result=sumRecords("Binance",trades,{price:t=>t.p,size:t=>t.q,time:t=>t.T,side:t=>t.m===true?"sell":"buy"});
   result.source=source+" aggregate trades";result.recordType="aggregate trade records";return result;
  })(),
  (async()=>{
   const u=new URL("https://api.bybit.com/v5/market/recent-trade");u.searchParams.set("category","spot");u.searchParams.set("symbol",symbol);u.searchParams.set("limit","60");
   const payload=await readJson(u.toString(),3500);if(payload.retCode!==0||!Array.isArray(payload.result?.list)||!payload.result.list.length)throw Error(payload.retMsg||"No Bybit spot records");
   const result=sumRecords("Bybit",payload.result.list,{price:t=>t.price,size:t=>t.size,time:t=>t.time,side:t=>t.side});
   result.source="Bybit spot recent trades";result.recordType="trade records";return result;
  })(),
  (async()=>{
   const base=symbol.slice(0,-quoteAsset.length);if(!base)throw Error("Cannot map symbol to OKX instrument");
   const u=new URL("https://www.okx.com/api/v5/market/trades");u.searchParams.set("instId",base+"-"+quoteAsset);u.searchParams.set("limit","500");
   const payload=await readJson(u.toString(),3500);if(payload.code!=="0"||!Array.isArray(payload.data)||!payload.data.length)throw Error(payload.msg||"No OKX spot records");
   const result=sumRecords("OKX",payload.data,{price:t=>t.px,size:t=>t.sz,time:t=>t.ts,side:t=>t.side});
   result.source="OKX spot recent trades";result.recordType="trade records";return result;
  })()
 ];
 const settled=await Promise.allSettled(jobs),exchanges=settled.map((item,i)=>item.status==="fulfilled"?item.value:unavailable(["Binance","Bybit","OKX"][i],String(item.reason?.message||"Feed unavailable").slice(0,100)));
 const active=exchanges.filter(x=>x.status==="LIVE"),buyAmount=active.reduce((s,x)=>s+x.buyAmount,0),sellAmount=active.reduce((s,x)=>s+x.sellAmount,0),recordCount=active.reduce((s,x)=>s+x.recordCount,0);
 if(!active.length)return {...(fallback||{}),isLiveTradeSnapshot:false,exchangeCount:0,recordCount:0,tradeCount:0,exchanges,quoteAsset,amountSource:"Completed-candle estimate · all live exchange feeds unavailable",snapshotAt:new Date().toISOString()};
 const firstTimes=active.map(x=>Date.parse(x.firstTradeAt)).filter(Number.isFinite),lastTimes=active.map(x=>Date.parse(x.lastTradeAt)).filter(Number.isFinite);
 return {buyAmount,sellAmount,amountDifference:buyAmount-sellAmount,quoteAsset,amountSource:"Combined public spot snapshots · "+active.map(x=>x.exchange).join(" + "),recordCount,tradeCount:recordCount,exchangeCount:active.length,exchangeCountRequested:3,exchanges,snapshotAt:new Date(Math.max(...lastTimes)).toISOString(),snapshotWindowStart:new Date(Math.min(...firstTimes)).toISOString(),snapshotWindowEnd:new Date(Math.max(...lastTimes)).toISOString(),isLiveTradeSnapshot:true,sampleNote:"Separate latest samples from each exchange; Binance records are aggregated trade records. This is not total exchange-wide or global market volume."};
}
function scoreWindow(rows, count){
 const sample=rows.slice(-count),vols=sample.map(x=>x.quoteVolume).filter(x=>x>0).sort((a,b)=>a-b),median=vols.length?vols[Math.floor(vols.length/2)]:0;
 let weighted=0,total=0,buyQuote=0,allQuote=0;
 for(const c of sample){const span=Math.max(1e-12,c.high-c.low),body=clamp((c.close-c.open)/span,-1,1),closePosition=clamp(((c.close-c.low)/span-.5)*2,-1,1),raw=body*.58+closePosition*.42,vol=Math.max(0,c.quoteVolume),relative=median>0?clamp(Math.sqrt(vol/median),.5,2):1,w=Math.max(1,relative);weighted+=raw*w;total+=w;if(Number.isFinite(c.takerBuyQuote)&&c.takerBuyQuote!==null&&vol>0){buyQuote+=c.takerBuyQuote;allQuote+=vol;}}
 const first=sample[0],last=sample.at(-1),ranges=[];
 for(let i=1;i<sample.length;i++){const c=sample[i],p=sample[i-1];ranges.push(Math.max(c.high-c.low,Math.abs(c.high-p.close),Math.abs(c.low-p.close)));}
 const atr=ranges.length?ranges.reduce((a,b)=>a+b,0)/ranges.length:Math.max(0,last.close*.001);
 const momentum=atr>0?clamp((last.close-first.open)/(atr*Math.sqrt(Math.max(1,sample.length-1))),-1,1):0;
 const buyCandles=sample.filter(c=>c.close>c.open).length,sellCandles=sample.filter(c=>c.close<c.open).length,flatCandles=sample.length-buyCandles-sellCandles;let measuredBuy=0,measuredSell=0,measuredBars=0,estimatedBuy=0,estimatedSell=0;for(const c of sample){const q=Math.max(0,Number(c.quoteVolume)||0);if(Number.isFinite(c.takerBuyQuote)&&c.takerBuyQuote!==null&&q>0){const b=clamp(c.takerBuyQuote,0,q);measuredBuy+=b;measuredSell+=q-b;measuredBars++;}else{const share=clamp(.5+((c.close-c.open)/Math.max(1e-12,c.high-c.low))*.25,0,1);estimatedBuy+=q*share;estimatedSell+=q*(1-share);}}const exactFlow=measuredBars===sample.length;const buyAmount=exactFlow?measuredBuy:estimatedBuy,sellAmount=exactFlow?measuredSell:estimatedSell;return {score:clamp((total?weighted/total:0)*.68+momentum*.32,-1,1),buyerShare:allQuote>0?buyQuote/allQuote:null,medianVolume:median,lastVolume:last.quoteVolume,buyCandles,sellCandles,flatCandles,buyAmount,sellAmount,amountDifference:buyAmount-sellAmount,amountSource:exactFlow?"exchange taker-buy volume":"candle-direction estimate",flowCandles:sample.length};
}
function findOrderBlockBattle(rows,price,pressureScore,tf){
 const bars=rows.slice(-30),recent=bars.slice(-16),ranges=recent.slice(1).map((c,i)=>Math.max(c.high-c.low,Math.abs(c.high-recent[i].close),Math.abs(c.low-recent[i].close)));
 const atr=ranges.length?ranges.reduce((a,b)=>a+b,0)/ranges.length:Math.max(price*.001,1e-9),candidates=[];
 for(let i=Math.max(0,bars.length-15);i<bars.length-3;i++){
  const c=bars[i],next=bars.slice(i+1,i+4),up=Math.max(...next.map(x=>x.high)),down=Math.min(...next.map(x=>x.low));
  if(c.close<c.open&&up-c.high>=atr*1.15)candidates.push({type:"buying",zone:{low:c.low,high:c.open,center:(c.low+c.open)/2},age:bars.length-1-i});
  if(c.close>c.open&&c.low-down>=atr*1.15)candidates.push({type:"selling",zone:{low:c.open,high:c.high,center:(c.open+c.high)/2},age:bars.length-1-i});
 }
 const block=candidates.filter(x=>price>=x.zone.low-atr*.15&&price<=x.zone.high+atr*.15).sort((a,b)=>a.age-b.age)[0];
 if(!block)return {timeframe:tf,active:false,pressureScore};
 const inside=price>=block.zone.low&&price<=block.zone.high,pressureSide=pressureScore>.12?"buyers":pressureScore<-.12?"sellers":"balanced";
 const reading=block.type==="buying"?(pressureSide==="buyers"?"buyers_defending":pressureSide==="sellers"?"sellers_overpowering":"battle_unresolved"):(pressureSide==="sellers"?"sellers_defending":pressureSide==="buyers"?"buyers_overpowering":"battle_unresolved");
 return {timeframe:tf,active:true,inside,blockType:block.type,zone:block.zone,pressureSide,reading,pressureScore,ageCandles:block.age,price};
}
function analyse(rows,tf,currentPrice){
 const recent=rows.slice(-24),last=recent.at(-1),short=scoreWindow(rows,4),long=scoreWindow(rows,12);
 const highs=recent.map(x=>x.high),lows=recent.map(x=>x.low),recentRows=rows.slice(-4);
 const recentHigh=Math.max(...recentRows.map(x=>x.high)),recentLow=Math.min(...recentRows.map(x=>x.low));
 const historicalHigh=Math.max(...highs),historicalLow=Math.min(...lows);
 const range=Math.max(last.close*.0005,(historicalHigh-historicalLow)*.015);
 const recentRange=Math.max(last.close*.00035,(recentHigh-recentLow)*.04);
 const buyerShare=short.buyerShare??long.buyerShare;
 const flow={buyCandles:short.buyCandles,sellCandles:short.sellCandles,flatCandles:short.flatCandles,buyAmount:short.buyAmount,sellAmount:short.sellAmount,amountDifference:short.amountDifference,amountSource:short.amountSource,candles:short.flowCandles,buyShare:short.buyAmount+short.sellAmount>0?short.buyAmount/(short.buyAmount+short.sellAmount):null};
 const scanPrice=Number.isFinite(Number(currentPrice))&&Number(currentPrice)>0?Number(currentPrice):last.close;
 const orderBlockBattle=findOrderBlockBattle(rows,scanPrice,short.score,tf);
 return {timeframe:tf,flow,score:long.score,recentScore:short.score,side:long.score>.12?"buyers":long.score<-.12?"sellers":"balanced",recentSide:short.score>.10?"buyers":short.score<-.10?"sellers":"balanced",price:last.close,closeTime:last.closeTime,volumeMultiple:short.medianVolume>0?short.lastVolume/short.medianVolume:null,buyerShare,source:rows.source||null,
 demandZone:{low:Math.max(0,historicalLow-range),high:historicalLow+range,center:historicalLow},
 supplyZone:{low:Math.max(0,historicalHigh-range),high:historicalHigh+range,center:historicalHigh},
 recentDemandZone:{low:Math.max(0,recentLow-recentRange),high:recentLow+recentRange,center:recentLow},
 recentSupplyZone:{low:Math.max(0,recentHigh-recentRange),high:recentHigh+recentRange,center:recentHigh},supportLevel:historicalLow,resistanceLevel:historicalHigh,recentSupportLevel:recentLow,recentResistanceLevel:recentHigh,orderBlockBattle};
}
function nearestLevel(valid,key,price,side){
 const candidates=valid.map(x=>({price:Number(x[key]),timeframe:x.timeframe})).filter(x=>Number.isFinite(x.price)&&(side==="below"?x.price<price:x.price>price));
 candidates.sort((a,b)=>Math.abs(a.price-price)-Math.abs(b.price-price));
 return candidates[0]||null;
}
function combine(results,symbol,currentPrice){
 const valid=results.filter(Boolean),buyers=valid.filter(x=>x.score>.12),sellers=valid.filter(x=>x.score<-.12),recentBuyers=valid.filter(x=>x.recentScore>.10),recentSellers=valid.filter(x=>x.recentScore<-.10);
 const sum=valid.reduce((s,x)=>s+x.score,0),overall=valid.length?sum/valid.length:0;
 const recentOverall=valid.length?valid.reduce((s,x)=>s+x.recentScore,0)/valid.length:0;
 const longSide=overall>.16&&buyers.length>=4?"buyers":overall<-.16&&sellers.length>=4?"sellers":"balanced";
 const freshSide=recentOverall>.14&&recentBuyers.length>=4?"buyers":recentOverall<-.14&&recentSellers.length>=4?"sellers":"balanced";
 const side=freshSide!=="balanced"?freshSide:longSide;
 const isFresh=freshSide!=="balanced";
 const zoneRows=side==="buyers"?(isFresh?recentBuyers:buyers):(side==="sellers"?(isFresh?recentSellers:sellers):[]);
 const key=side==="buyers"?(isFresh?"recentDemandZone":"demandZone"):(isFresh?"recentSupplyZone":"supplyZone");
 const weights=zoneRows.map(x=>({x,w:Math.abs(isFresh?x.recentScore:x.score)*(1+Math.log2(1+(MS[x.timeframe]||60000)/60000)/5)}));
 const total=weights.reduce((s,o)=>s+o.w,0),center=total?weights.reduce((s,o)=>s+o.x[key].center*o.w,0)/total:null;
 const width=total?weights.reduce((s,o)=>s+(o.x[key].high-o.x[key].low)*o.w,0)/total:0;
 const price=Number.isFinite(Number(currentPrice))&&Number(currentPrice)>0?Number(currentPrice):(valid.at(0)?.price||null),zone=center===null?null:{low:Math.max(0,center-width/2),high:center+width/2,center};
 const support=nearestLevel(valid,"recentSupportLevel",price,"below")||nearestLevel(valid,"supportLevel",price,"below");
 const resistance=nearestLevel(valid,"recentResistanceLevel",price,"above")||nearestLevel(valid,"resistanceLevel",price,"above");
 const nextDirection=recentOverall>.08?"up":recentOverall<-.08?"down":"unclear";
 const nextArea=nextDirection==="up"?resistance:nextDirection==="down"?support:null;
 const blockRows=valid.map(x=>x.orderBlockBattle).filter(x=>x&&x.active);
 const blockCounts={buyers_defending:0,sellers_overpowering:0,sellers_defending:0,buyers_overpowering:0,battle_unresolved:0};
 for(const b of blockRows)blockCounts[b.reading]=(blockCounts[b.reading]||0)+1;
 const blockPriority=["buyers_defending","sellers_overpowering","sellers_defending","buyers_overpowering","battle_unresolved"];
 const blockReading=blockRows.length?blockPriority.sort((a,b)=>blockCounts[b]-blockCounts[a])[0]:"no_active_block";
 const blockLabels={buyers_defending:"Buyers defending the buying block",sellers_overpowering:"Sellers overpowering the buying block",sellers_defending:"Sellers defending the selling block",buyers_overpowering:"Buyers overpowering the selling block",battle_unresolved:"Pressure battle unresolved",no_active_block:"No active order block at current price"};
 const currentBlockBattle={active:blockRows.length>0,reading:blockReading,label:blockLabels[blockReading],blockType:blockRows[0]?.blockType||null,timeframes:blockRows.length,insideCount:blockRows.filter(x=>x.inside).length,zone:blockRows[0]?.zone||null,pressureSide:blockRows[0]?.pressureSide||"balanced",observations:blockRows.slice(0,8)};
 const sorted=valid.slice().sort((a,b)=>Math.abs(b.recentScore)-Math.abs(a.recentScore));
 const agreeing=side==="buyers"?(isFresh?recentBuyers:buyers):(side==="sellers"?(isFresh?recentSellers:sellers):[]);
 const strength=Math.round(Math.abs(isFresh?recentOverall:overall)*100);
 const focus=valid.find(x=>x.timeframe==="15m")||valid[0];
 const flow=focus?.flow||null;
 const decisiveBlock=["buyers_defending","sellers_overpowering","sellers_defending","buyers_overpowering"].includes(blockReading);
 const blockAlert=side==="balanced"&&decisiveBlock&&blockRows.length>=2&&Number(blockCounts[blockReading])>=2;
 const blockSide=["buyers_defending","buyers_overpowering"].includes(blockReading)?"buyers":"sellers";
 // Early watch is labelled separately from confirmed multi-timeframe dominance.
 const earlySide=recentBuyers.length>=6&&recentOverall>=.08?"buyers":recentSellers.length>=6&&recentOverall<=-.08?"sellers":buyers.length>=6&&overall>=.10?"buyers":sellers.length>=6&&overall<=-.10?"sellers":"balanced";
 const earlyWatch=side==="balanced"&&!blockAlert&&earlySide!=="balanced";
 const alertSide=side!=="balanced"?side:(blockAlert?blockSide:(earlyWatch?earlySide:"balanced"));
 const alert=alertSide!=="balanced"?{
  id:symbol+"|"+alertSide+"|"+(earlyWatch?"early-watch":(isFresh?"fresh":"established"))+"|"+(blockAlert?"block-"+blockReading:"pressure")+"|"+Math.floor(Date.now()/120000),
  symbol,direction:alertSide==="buyers"?"buy_pressure":"sell_pressure",side:alertSide,marketDominance:side,alertReason:blockAlert?"order_block_battle":(earlyWatch?"early_pressure_watch":"multi_timeframe_dominance"),price,zone,support,resistance,nextDirection,nextArea,currentBlockBattle,flow,
  pressureAge:blockAlert?"Order-block battle update":(earlyWatch?"Early multi-timeframe pressure watch":(isFresh?"Fresh pressure move":"Established pressure zone")),
  zoneType:side==="buyers"?(isFresh?"Recent buying-pressure area":"Established buying accumulation region"):(side==="sellers"?(isFresh?"Recent selling-pressure area":"Established selling accumulation region"):"Early estimated pressure region"),
  strength:blockAlert?Math.round(blockRows.filter(x=>x.orderBlockBattle.reading===blockReading).length/Math.max(1,valid.length)*100):Math.round(Math.abs(earlyWatch?recentOverall:(isFresh?recentOverall:overall))*100),overallScore:isFresh?recentOverall:overall,recentScore:recentOverall,longerTermScore:overall,
  agreeingTimeframes:blockAlert?blockRows.filter(x=>x.orderBlockBattle.reading===blockReading).map(x=>x.timeframe):agreeing.map(x=>x.timeframe),buyerTimeframes:buyers.map(x=>x.timeframe),sellerTimeframes:sellers.map(x=>x.timeframe),
  recentBuyerTimeframes:recentBuyers.map(x=>x.timeframe),recentSellerTimeframes:recentSellers.map(x=>x.timeframe),
  timeframeCount:valid.length,buyerCount:buyers.length,sellerCount:sellers.length,recentBuyerCount:recentBuyers.length,recentSellerCount:recentSellers.length,
  supportZone:side==="buyers"?zone:null,resistanceZone:side==="sellers"?zone:null,
  strongestTimeframes:sorted.slice(0,5).map(x=>({timeframe:x.timeframe,side:x.recentSide,score:x.recentScore})),
  buyerShare:zoneRows.filter(x=>x.buyerShare!==null).length?zoneRows.filter(x=>x.buyerShare!==null).reduce((s,x)=>s+x.buyerShare,0)/zoneRows.filter(x=>x.buyerShare!==null).length:null,
  arrivedAt:new Date().toISOString(),
  note:"Estimated from recent and completed candle bodies, close position, relative volume and momentum across multiple timeframes. It is not confirmed exchange-wide order flow."
 }:null;
 return {symbol,checkedAt:new Date().toISOString(),timeframes:valid,flow,support,resistance,nextDirection,nextArea,currentBlockBattle,dominance:{side,strength,buyerCount:buyers.length,sellerCount:sellers.length,recentBuyerCount:recentBuyers.length,recentSellerCount:recentSellers.length,balancedCount:valid.length-buyers.length-sellers.length,score:overall,recentScore:recentOverall},buyingZone:side==="buyers"?zone:null,sellingZone:side==="sellers"?zone:null,alert,source:"recent and multi-timeframe completed-candle pressure estimate"};
}
module.exports=async(req,res)=>{
 if(req.method!=="POST")return send(res,405,{error:"POST required"});
 const body=req.body||{},symbol=String(body.symbol||"BTCUSDT").toUpperCase(),currentPrice=Number(body.currentPrice);
 if(!/^[A-Z0-9]{5,20}$/.test(symbol))return send(res,400,{error:"Invalid symbol."});
 try{
  const results=await Promise.all(TIMEFRAMES.map(async tf=>{try{const feed=await getRows(symbol,tf);const result=analyse(feed.rows,tf,currentPrice);result.source=feed.source;return result;}catch(error){return {timeframe:tf,error:String(error.message||error)};}}));
  const valid=results.filter(x=>!x.error),combined=combine(valid,symbol,currentPrice);const liveFlow=await getLiveTradeFlow(symbol,combined.flow);combined.flow=liveFlow;if(combined.alert)combined.alert.flow=liveFlow;
  return send(res,200,{...combined,failedTimeframes:results.filter(x=>x.error).map(x=>({timeframe:x.timeframe,error:x.error})),timeframesChecked:valid.length,timeframesRequested:TIMEFRAMES.length});
 }catch(error){return send(res,502,{error:"Could not scan all timeframe pressure.",detail:String(error.message||error).slice(0,220)});}
};
