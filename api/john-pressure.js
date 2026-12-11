const TIMEFRAMES=["1m","3m","5m","15m","30m","1h","2h","4h","6h","8h","12h","1d","3d","1w","1M"];
const MS={"1m":60000,"3m":180000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"2h":7200000,"4h":14400000,"6h":21600000,"8h":28800000,"12h":43200000,"1d":86400000,"3d":259200000,"1w":604800000,"1M":2592000000};
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
function send(res,status,body){res.status(status).setHeader("Cache-Control","no-store");res.json(body);}
async function getRows(symbol,tf){
 const now=Date.now(),hosts=["https://api.binance.com","https://data-api.binance.vision"];
 for(const host of hosts){
  try{
   const u=new URL(host+"/api/v3/klines");u.searchParams.set("symbol",symbol);u.searchParams.set("interval",tf);u.searchParams.set("limit","90");
   const r=await fetch(u);if(!r.ok)throw Error("HTTP "+r.status);const raw=await r.json();
   const rows=raw.filter(k=>Number(k[6])<now).map(k=>({openTime:Number(k[0]),closeTime:Number(k[6]),open:Number(k[1]),high:Number(k[2]),low:Number(k[3]),close:Number(k[4]),volume:Number(k[7])||0,quoteVolume:Number(k[7])||0,takerBuyQuote:Number(k[10])||null}));
   if(rows.length>=12)return {rows,source:host.includes("vision")?"Binance data mirror":"Binance"};
  }catch(_){}
 }
 const map={"1m":"1","3m":"3","5m":"5","15m":"15","30m":"30","1h":"60","2h":"120","4h":"240","6h":"360","8h":"240","12h":"720","1d":"D","3d":"D","1w":"W","1M":"M"};
 const u=new URL("https://api.bybit.com/v5/market/kline");u.searchParams.set("category","spot");u.searchParams.set("symbol",symbol);u.searchParams.set("interval",map[tf]);u.searchParams.set("limit","1000");
 const r=await fetch(u);if(!r.ok)throw Error("Bybit HTTP "+r.status);const data=await r.json();if(data.retCode!==0||!Array.isArray(data.result?.list))throw Error(data.retMsg||"No Bybit candles");
 let bars=data.result.list.map(k=>({openTime:Number(k[0]),open:Number(k[1]),high:Number(k[2]),low:Number(k[3]),close:Number(k[4]),quoteVolume:Number(k[6])||0,takerBuyQuote:null})).sort((a,b)=>a.openTime-b.openTime);
 if(tf==="8h"||tf==="3d"){const grouped=new Map();for(const b of bars){const bucket=Math.floor(b.openTime/MS[tf])*MS[tf],p=grouped.get(bucket);if(!p)grouped.set(bucket,{...b,openTime:bucket});else{p.high=Math.max(p.high,b.high);p.low=Math.min(p.low,b.low);p.close=b.close;p.quoteVolume+=b.quoteVolume;}}bars=[...grouped.values()].sort((a,b)=>a.openTime-b.openTime);}
 const rows=bars.map(b=>({...b,closeTime:(tf==="1M"?Date.UTC(new Date(b.openTime).getUTCFullYear(),new Date(b.openTime).getUTCMonth()+1,1)-1:b.openTime+MS[tf]-1)})).filter(b=>b.closeTime<now);
 if(rows.length<12)throw Error("Not enough completed candles for "+tf);
 return {rows,source:"Bybit spot fallback"};
}
function analyse(rows,tf){
 const recent=rows.slice(-24),last=recent.at(-1),sample=recent.slice(-12);
 const ranges=[];for(let i=1;i<recent.length;i++){const c=recent[i],p=recent[i-1];ranges.push(Math.max(c.high-c.low,Math.abs(c.high-p.close),Math.abs(c.low-p.close)));}
 const atr=ranges.length?ranges.slice(-14).reduce((a,b)=>a+b,0)/Math.min(14,ranges.length):0;
 let weighted=0,total=0,buyQuote=0,allQuote=0;
 const vols=sample.map(x=>x.quoteVolume).filter(x=>x>0).sort((a,b)=>a-b),median=vols.length?vols[Math.floor(vols.length/2)]:0;
 for(const c of sample){const span=Math.max(1e-12,c.high-c.low),body=clamp((c.close-c.open)/span,-1,1),closePosition=clamp(((c.close-c.low)/span-.5)*2,-1,1),raw=body*.58+closePosition*.42,vol=Math.max(0,c.quoteVolume),relative=median>0?clamp(Math.sqrt(vol/median),.5,2):1,w=Math.max(1,relative);weighted+=raw*w;total+=w;if(Number.isFinite(c.takerBuyQuote)&&c.takerBuyQuote!==null&&vol>0){buyQuote+=c.takerBuyQuote;allQuote+=vol;}}
 const candleScore=total?weighted/total:0,from=sample[0].open,lastClose=last.close,denom=atr*Math.sqrt(Math.max(1,sample.length-1)),momentum=denom>0?clamp((lastClose-from)/denom,-1,1):0;
 const score=clamp(candleScore*.68+momentum*.32,-1,1),high=Math.max(...recent.map(x=>x.high)),low=Math.min(...recent.map(x=>x.low)),width=Math.max(atr*.22,lastClose*.0005);
 const buyerShare=allQuote>0?buyQuote/allQuote:null;
 return {timeframe:tf,score,side:score>.12?"buyers":score<-.12?"sellers":"balanced",price:lastClose,closeTime:last.closeTime,volumeMultiple:median>0?last.quoteVolume/median:null,buyerShare,source:rows.source||null,demandZone:{low:Math.max(0,low-width),high:low+width,center:low},supplyZone:{low:Math.max(0,high-width),high:high+width,center:high}};
}
function combine(results,symbol){
 const valid=results.filter(Boolean),buyers=valid.filter(x=>x.score>.12),sellers=valid.filter(x=>x.score<-.12),sum=valid.reduce((s,x)=>s+x.score,0),overall=valid.length?sum/valid.length:0;
 const side=overall>.16&&buyers.length>=4?"buyers":overall<-.16&&sellers.length>=4?"sellers":"balanced";
 const zoneRows=side==="buyers"?buyers:side==="sellers"?sellers:[];
 const key=side==="buyers"?"demandZone":"supplyZone";
 const weights=zoneRows.map(x=>({x,w:Math.abs(x.score)*(1+Math.log2(1+(MS[x.timeframe]||60000)/60000)/5)}));
 const total=weights.reduce((s,o)=>s+o.w,0),center=total?weights.reduce((s,o)=>s+o.x[key].center*o.w,0)/total:null;
 const width=total?weights.reduce((s,o)=>s+(o.x[key].high-o.x[key].low)*o.w,0)/total:0;
 const price=valid.at(0)?.price||null;
 const zone=center===null?null:{low:Math.max(0,center-width/2),high:center+width/2,center};
 const sorted=valid.slice().sort((a,b)=>Math.abs(b.score)-Math.abs(a.score));
 const agreeing=side==="buyers"?buyers:side==="sellers"?sellers:[];
 const strength=Math.round(Math.abs(overall)*100);
 const closes=valid.map(x=>x.timeframe+":"+x.closeTime).join("|");
 const alert=side!=="balanced"?{
  id:symbol+"|"+side+"|"+Math.floor(Date.now()/300000),
  symbol,direction:side==="buyers"?"buy_pressure":"sell_pressure",
  side,price,zone,zoneType:side==="buyers"?"Buying accumulation region":"Selling accumulation region",
  strength,overallScore:overall,
  agreeingTimeframes:agreeing.map(x=>x.timeframe),
  buyerTimeframes:buyers.map(x=>x.timeframe),sellerTimeframes:sellers.map(x=>x.timeframe),
  timeframeCount:valid.length,buyerCount:buyers.length,sellerCount:sellers.length,
  supportZone:side==="buyers"?zone:null,resistanceZone:side==="sellers"?zone:null,
  strongestTimeframes:sorted.slice(0,5).map(x=>({timeframe:x.timeframe,side:x.side,score:x.score})),
  buyerShare:zoneRows.length?zoneRows.filter(x=>x.buyerShare!==null).reduce((s,x)=>s+x.buyerShare,0)/Math.max(1,zoneRows.filter(x=>x.buyerShare!==null).length):null,
  arrivedAt:new Date().toISOString(),
  note:"Calculated pressure estimate from completed-candle body, close position, relative volume and momentum across all 15 timeframes. It is not confirmed exchange-wide order flow."
 }:null;
 return {symbol,checkedAt:new Date().toISOString(),timeframes:valid,dominance:{side,strength,buyerCount:buyers.length,sellerCount:sellers.length,balancedCount:valid.length-buyers.length-sellers.length,score:overall},buyingZone:side==="buyers"?zone:null,sellingZone:side==="sellers"?zone:null,alert,source:"multi-timeframe completed-candle estimate"};
}
module.exports=async(req,res)=>{
 if(req.method!=="POST")return send(res,405,{error:"POST required"});
 const body=req.body||{},symbol=String(body.symbol||"BTCUSDT").toUpperCase();
 if(!/^[A-Z0-9]{5,20}$/.test(symbol))return send(res,400,{error:"Invalid symbol."});
 try{
  const results=await Promise.all(TIMEFRAMES.map(async tf=>{try{const feed=await getRows(symbol,tf);const result=analyse(feed.rows,tf);result.source=feed.source;return result;}catch(error){return {timeframe:tf,error:String(error.message||error)};}}));
  const valid=results.filter(x=>!x.error),combined=combine(valid,symbol);
  return send(res,200,{...combined,failedTimeframes:results.filter(x=>x.error).map(x=>({timeframe:x.timeframe,error:x.error})),timeframesChecked:valid.length,timeframesRequested:TIMEFRAMES.length});
 }catch(error){return send(res,502,{error:"Could not scan all timeframe pressure.",detail:String(error.message||error).slice(0,220)});}
};
