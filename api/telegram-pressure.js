module.exports=async(req,res)=>{
 if(req.method!=="POST"){res.setHeader("Allow","POST");return res.status(405).json({error:"POST required"});}
 const token=process.env.TELEGRAM_BOT_TOKEN,chatId=process.env.TELEGRAM_CHAT_ID;
 if(!token||!chatId)return res.status(503).json({error:"Telegram notifications are not configured."});
 const a=req.body&&req.body.alert;
 if(!a||!["buyers","sellers"].includes(a.side))return res.status(400).json({error:"Invalid pressure alert."});
 const money=n=>Number.isFinite(Number(n))?Number(n).toLocaleString("en-US",{maximumFractionDigits:6}):"n/a";
 const zone=a.zone&&Number.isFinite(Number(a.zone.low))&&Number.isFinite(Number(a.zone.high))?money(a.zone.low)+" - "+money(a.zone.high):"not available";
 const message=[
  "JOHN MARKET LAB · PRESSURE NOTICE",
  (a.side==="buyers"?"BUYERS DOMINATING":"SELLERS DOMINATING")+" · "+String(a.symbol||"").slice(0,20),
  "Current price: "+money(a.price),
  "Accumulation region: "+zone,
  "Timeframes agreeing: "+(Array.isArray(a.agreeingTimeframes)?a.agreeingTimeframes.join(", "):"n/a"),
  "Scan coverage: "+Number(a.timeframeCount||0)+"/15",
  "Calculated strength: "+Number(a.strength||0)+"/100",
  "Estimate from completed candles, volume and momentum; not confirmed exchange-wide order flow."
 ].join("\n");
 try{
  const response=await fetch("https://api.telegram.org/bot"+token+"/sendMessage",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:chatId,text:message,disable_web_page_preview:true})});
  const data=await response.json();
  if(!response.ok||!data.ok)return res.status(502).json({error:"Telegram delivery failed."});
  return res.status(200).json({sent:true});
 }catch(_){return res.status(502).json({error:"Telegram service unavailable."});}
};