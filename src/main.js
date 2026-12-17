import './input.css';
import {GoogleGenAI} from '@google/genai';
import {SOURCE_LANGUAGES, TARGET_LANGUAGES} from './languages.js';

const LIVE_MODEL="gemini-4-live-translate";
const FLUSH_TIMEOUT_MS=7000;
const FINAL_RESULT_TIMEOUT_MS=5000;

const $=id=>document.getElementById(id);
const debugLines=[];
function log(t){
  debugLines.push(String(t));
  if(debugLines.length>200) debugLines.shift();
  $("debug").textContent=debugLines.join("\n");
  $("debug").scrollTop=$("debug").scrollHeight;
  console.log(t);
}
function setStatus(t){ $("status").textContent=t; log("[status] "+t); }
for(const language of SOURCE_LANGUAGES){
  const label=document.createElement("label");
  const input=document.createElement("input");
  const name=document.createElement("span");
  input.type="checkbox";
  input.value=language.code;
  input.checked=language.selectedByDefault===true;
  name.textContent=language.label;
  label.appendChild(input);
  label.appendChild(name);
  $("sourceLanguageOptions").appendChild(label);
}
for(const language of TARGET_LANGUAGES){
  const option=document.createElement("option");
  option.value=language.code;
  option.textContent=language.label;
  $("targetLanguage").appendChild(option);
  if(language.selectedByDefault) $("targetLanguage").value=language.code;
}
const sourceOptions=[...$("sourceLanguageOptions").querySelectorAll("input")];
const LEGACY_SOURCE_LANGUAGE_CODES={
  "ja-JP":"ja",
  "zh-TW":"zh-Hant",
  "zh-CN":"zh-Hans",
  "ko-KR":"ko",
  "fr-FR":"fr",
  "de-DE":"de",
  "es-ES":"es",
  "it-IT":"it"
};
function selectedSourceLanguages(){ return sourceOptions.filter(option=>option.checked).map(option=>option.value); }
function setSourceLanguages(codes){
  const selected=new Set(codes.map(code=>LEGACY_SOURCE_LANGUAGE_CODES[code]||code));
  sourceOptions.forEach(option=>{ option.checked=selected.has(option.value); });
}
window.onload=()=>{
  const languages=localStorage.getItem("source_languages");
  const legacyLanguage=localStorage.getItem("source_language");
  if(languages!==null) setSourceLanguages(languages?languages.split(","):[]);
  else if(legacyLanguage!==null) setSourceLanguages(legacyLanguage?[legacyLanguage]:[]);
  const target=localStorage.getItem("target_language");
  if(target!==null && [...$("targetLanguage").options].some(option=>option.value===target)) $("targetLanguage").value=target;
  updateLanguageControls(false);
  const key=localStorage.getItem("gemini_api_key");
  if(key){ $("apiKey").value=key; prepareConnection(key); }
};
$("openSettings").onclick=()=>{ $("mainPage").hidden=true; $("openSettings").hidden=true; $("settingsPage").hidden=false; };
$("closeSettings").onclick=()=>{ $("settingsPage").hidden=true; $("mainPage").hidden=false; $("openSettings").hidden=false; };
$("saveKey").onclick=()=>{
  const key=$("apiKey").value.trim();
  if(!key) return alert("Please enter an API key.");
  localStorage.setItem("gemini_api_key",key);
  if(!active && (!prepared || prepared.key!==key)) prepareConnection(key);
  alert("Saved.");
};
$("clearKey").onclick=()=>{
  localStorage.removeItem("gemini_api_key"); $("apiKey").value="";
  if(prepared){ cleanup(prepared); setStatus("Not started"); }
};
function updateLanguageControls(disabled){
  const selected=sourceOptions.filter(option=>option.checked);
  $("sourceLanguageLabel").textContent=selected.length?selected.map(option=>SOURCE_LANGUAGES.find(language=>language.code===option.value).label).join(", "):"Auto-detect";
  $("sourceLanguageSummary").setAttribute("aria-label","Source languages: "+$("sourceLanguageLabel").textContent);
  $("sourceLanguageOptions").disabled=disabled;
  $("sourceLanguageSummary").setAttribute("aria-disabled",String(disabled));
  if(disabled) $("sourceLanguages").open=false;
  $("targetLanguage").disabled=disabled;
}
function languagesChanged(){
  localStorage.setItem("source_languages",selectedSourceLanguages().join(","));
  localStorage.setItem("target_language",$("targetLanguage").value);
  updateLanguageControls(false);
  if(!active && $("apiKey").value.trim()) prepareConnection($("apiKey").value.trim());
}
sourceOptions.forEach(option=>{ option.onchange=languagesChanged; });
$("sourceLanguageSummary").onclick=event=>{ if(active) event.preventDefault(); };
document.addEventListener("click",event=>{
  if(!$("sourceLanguages").contains(event.target)) $("sourceLanguages").open=false;
});
$("autoDetect").onclick=()=>{ setSourceLanguages([]); languagesChanged(); };
$("targetLanguage").onchange=languagesChanged;

let active=null;
let prepared=null;
const workletCode=`
class PcmCapture extends AudioWorkletProcessor {
  constructor(){
    super();
    this.samples=Array(16).fill(0);
    this.position=16;
    this.step=sampleRate/16000;
    this.cutoff=Math.min(1,16000/sampleRate)*0.9;
    this.chunk=[];
    this.port.onmessage=e=>{
      if(e.data==="flush"){
        this.emit();
        this.port.postMessage({done:true});
      }
    };
  }
  emit(){
    if(!this.chunk.length) return;
    const bytes=new ArrayBuffer(this.chunk.length*2);
    const view=new DataView(bytes);
    this.chunk.forEach((value,i)=>view.setInt16(i*2,value,true));
    this.chunk=[];
    this.port.postMessage({audio:bytes},[bytes]);
  }
  process(inputs){
    const input=inputs[0]?.[0];
    if(!input) return true;
    for(const value of input) this.samples.push(value);
    // Windowed-sinc low-pass filtering prevents aliasing when downsampling.
    while(this.position+16<this.samples.length){
      const center=Math.floor(this.position);
      let sum=0, weightSum=0;
      for(let i=center-15;i<=center+16;i++){
        const distance=i-this.position;
        if(Math.abs(distance)>=16) continue;
        const x=Math.PI*distance*this.cutoff;
        const sinc=x===0?1:Math.sin(x)/x;
        const weight=this.cutoff*sinc*(0.5+0.5*Math.cos(Math.PI*distance/16));
        sum+=this.samples[i]*weight;
        weightSum+=weight;
      }
      const value=Math.max(-1,Math.min(1,sum/weightSum));
      this.chunk.push(value<0?Math.round(value*32768):Math.round(value*32767));
      if(this.chunk.length===1600) this.emit();
      this.position+=this.step;
    }
    const consumed=Math.floor(this.position)-16;
    if(consumed>0){
      this.samples.splice(0,consumed);
      this.position-=consumed;
    }
    return true;
  }
}
registerProcessor("pcm-capture",PcmCapture);
`;

function isActive(session){ return active===session; }
function isCurrent(session){ return isActive(session) || prepared===session; }
function stopCapture(session){
  if(session.source){ session.source.disconnect(); session.source=null; }
  if(session.stream){ session.stream.getTracks().forEach(track=>track.stop()); session.stream=null; }
}
function cleanup(session){
  if(session.timer) clearTimeout(session.timer);
  if(session.setupTimer) clearTimeout(session.setupTimer);
  if(session.idleTimer) clearTimeout(session.idleTimer);
  stopCapture(session);
  if(session.processor){ session.processor.port.onmessage=null; session.processor.disconnect(); session.processor=null; }
  if(session.gain){ session.gain.disconnect(); session.gain=null; }
  if(session.abortController){ session.abortController.abort(); session.abortController=null; }
  if(session.live){ const live=session.live; session.live=null; session.liveConnected=false; live.close(); }
  if(session.audioCtx && session.audioCtx.state!=="closed"){
    session.audioCtx.close().catch(err=>log("Failed to close audio: "+err.message));
  }
  if(isActive(session)){
    active=null;
    $("start").disabled=false;
    updateLanguageControls(false);
  }
  if(prepared===session) prepared=null;
}
function fail(session,message){
  if(!isCurrent(session)) return;
  cleanup(session);
  setStatus("Failed: "+message);
}
function prepareConnection(key){
  if(prepared) cleanup(prepared);
  const session=prepared={key,languages:selectedSourceLanguages(),targetLanguage:$("targetLanguage").value,stopping:false};
  setStatus("Preconnecting to Gemini...");
  session.connection=connect(session,key).then(()=>{
    if(prepared!==session) return;
    setStatus("Connected and ready to start transcription.");
    session.idleTimer=setTimeout(()=>{
      if(prepared!==session) return;
      cleanup(session);
      setStatus("The preconnection expired; it will reconnect when you start.");
    },90000);
  }).catch(err=>fail(session,err.message));
  return session;
}
function sendAudio(session,buffer){
  if(!isActive(session) || !session.liveConnected || !session.live) return;
  const bytes=new Uint8Array(buffer);
  const base64=btoa(String.fromCharCode(...bytes));
  session.live.sendRealtimeInput({audio:{data:base64,mimeType:"audio/pcm;rate=16000"}});
}
function connect(session,apiKey){
  const client=new GoogleGenAI({apiKey,httpOptions:{apiVersion:"v1beta"}});
  const liveApiClient=client.live.apiClient;
  const getWebsocketBaseUrl=liveApiClient.getWebsocketBaseUrl.bind(liveApiClient);
  // The SDK serializes the host with a trailing slash, then appends another before /ws.
  liveApiClient.getWebsocketBaseUrl=()=>getWebsocketBaseUrl().replace(/\/+$/,"");
  const abortController=session.abortController=new AbortController();
  return new Promise((resolve,reject)=>{
    let setupComplete=false;
    let liveConnected=false;
    const resolveWhenReady=()=>{
      if(!setupComplete || !liveConnected) return;
      clearTimeout(session.setupTimer);
      session.setupTimer=null;
      resolve();
    };
    session.setupTimer=setTimeout(()=>{
      abortController.abort();
      reject(new Error("Timed out waiting for Gemini setup."));
    },15000);
    client.live.connect({
      model:LIVE_MODEL,
      config:{
        abortSignal:abortController.signal,
        responseModalities:["AUDIO"],
        inputAudioTranscription:session.languages.length?{languageCodes:session.languages}:{},
        outputAudioTranscription:{},
        translationConfig:{targetLanguageCode:session.targetLanguage}
      },
      callbacks:{
        onopen:()=>{ session.liveConnected=true; },
        onmessage:msg=>{
          if(!isCurrent(session)) return;
          if(msg.setupComplete){
            setupComplete=true;
            resolveWhenReady();
          }
          if(msg.goAway){
            if(prepared===session){ cleanup(session); setStatus("The preconnection is ending; it will reconnect when you start."); return; }
            setStatus("The connection is ending soon. Stop and start again.");
          }
          const content=msg.serverContent;
          if(session.originalEl && content?.inputTranscription?.text) session.originalEl.textContent+=content.inputTranscription.text;
          if(session.translatedEl && content?.outputTranscription?.text) session.translatedEl.textContent+=content.outputTranscription.text;
        },
        onerror:event=>{
          console.error("Gemini Live API error",event);
          log("Gemini Live API error: "+(event.message||"check the connection status."));
        },
        onclose:event=>{
          session.liveConnected=false;
          log("Gemini Live API closed code="+event.code+" reason="+event.reason);
          if(!setupComplete) reject(new Error("Connection closed before setup completed ("+event.code+") "+event.reason));
          else if(isCurrent(session)){
            if(session.stopping && event.code===1000){ cleanup(session); setStatus("Stopped"); }
            else fail(session,"Connection interrupted ("+event.code+") "+event.reason);
          }
        }
      }
    }).then(live=>{
      session.live=live;
      if(session.abortController===abortController) session.abortController=null;
      liveConnected=true;
      if(!isCurrent(session)){
        session.live=null;
        session.liveConnected=false;
        live.close();
        return;
      }
      resolveWhenReady();
    },err=>{
      clearTimeout(session.setupTimer);
      session.setupTimer=null;
      if(session.abortController===abortController) session.abortController=null;
      reject(err);
    });
  });
}
function addResult(){
  const block=document.createElement("div"); block.className="border-b border-[#eee] py-3";
  const originalLabel=document.createElement("div"); originalLabel.textContent="Original";
  const originalEl=document.createElement("div"); originalEl.className="text-[15px] whitespace-pre-wrap text-[#666]";
  const translatedLabel=document.createElement("div"); translatedLabel.textContent=$("targetLanguage").selectedOptions[0].textContent;
  const translatedEl=document.createElement("div"); translatedEl.className="mt-1 text-xl font-bold whitespace-pre-wrap text-black";
  block.appendChild(originalLabel); block.appendChild(originalEl);
  block.appendChild(translatedLabel); block.appendChild(translatedEl);
  $("result").appendChild(block);
  return {originalEl,translatedEl};
}

$("start").onclick=async()=>{
  if(active) return;
  const apiKey=$("apiKey").value.trim();
  if(!apiKey) return alert("Please enter an API key in Settings first.");
  debugLines.length=0;
  $("debug").textContent="";
  if(prepared && (prepared.key!==apiKey || prepared.languages.join(",")!==selectedSourceLanguages().join(",") || prepared.targetLanguage!==$("targetLanguage").value)) cleanup(prepared);
  const session=prepared || prepareConnection(apiKey);
  prepared=null;
  active=session;
  if(session.idleTimer){ clearTimeout(session.idleTimer); session.idleTimer=null; }
  Object.assign(session,addResult());
  $("start").disabled=true;
  updateLanguageControls(true);
  try{
    if(!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone unavailable; use HTTPS or localhost.");
    const AudioContextClass=window.AudioContext||window.webkitAudioContext;
    if(!AudioContextClass) throw new Error("This browser does not support Web Audio.");
    session.audioCtx=new AudioContextClass();
    if(session.audioCtx.state==="suspended") await session.audioCtx.resume();
    if(!isActive(session)) return;
    setStatus("Requesting microphone permission...");
    const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}});
    if(!isActive(session)){ stream.getTracks().forEach(track=>track.stop()); return; }
    session.stream=stream;
    log("Microphone: "+(stream.getAudioTracks()[0]?.label||"")+", audio sample rate: "+session.audioCtx.sampleRate);
    if(!session.audioCtx.audioWorklet) throw new Error("This browser does not support AudioWorklet, or it is unavailable; use HTTPS or localhost.");
    const workletUrl=URL.createObjectURL(new Blob([workletCode],{type:"text/javascript"}));
    try{ await session.audioCtx.audioWorklet.addModule(workletUrl); }
    finally{ URL.revokeObjectURL(workletUrl); }
    if(!isActive(session)) return;
    setStatus("Connecting to Gemini...");
    await session.connection;
    if(!isActive(session)) return;
    session.source=session.audioCtx.createMediaStreamSource(stream);
    session.processor=new AudioWorkletNode(session.audioCtx,"pcm-capture");
    session.processor.onprocessorerror=()=>fail(session,"Audio processing failed.");
    session.processor.port.onmessage=e=>{
      if(!isActive(session)) return;
      if(e.data.audio) sendAudio(session,e.data.audio);
      if(e.data.done && session.stopping){
        if(session.liveConnected && session.live){
          session.live.sendRealtimeInput({audioStreamEnd:true});
          clearTimeout(session.timer);
          session.timer=setTimeout(()=>{ if(isActive(session)){ cleanup(session); setStatus("Stopped"); } },FINAL_RESULT_TIMEOUT_MS);
        }else{ cleanup(session); setStatus("Stopped"); }
      }
    };
    session.gain=session.audioCtx.createGain();
    session.gain.gain.value=0;
    session.source.connect(session.processor);
    session.processor.connect(session.gain);
    session.gain.connect(session.audioCtx.destination);
    setStatus("Transcribing...");
  }catch(err){
    console.error(err);
    fail(session,err.message);
  }
};
$("stop").onclick=()=>{
  const session=active;
  if(!session || session.stopping) return;
  session.stopping=true;
  stopCapture(session);
  if(session.processor && session.liveConnected && session.live){
    setStatus("Receiving the final translation...");
    session.processor.port.postMessage("flush");
    session.timer=setTimeout(()=>{ if(isActive(session)){ cleanup(session); setStatus("Stopped"); } },FLUSH_TIMEOUT_MS);
  }else{
    cleanup(session);
    setStatus("Stopped");
  }
};
