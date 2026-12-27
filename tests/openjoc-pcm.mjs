// node deccmp.mjs ref.wasm new.wasm file secs [cfg...]: PCM and object records in lockstep.
import fs from "node:fs";
const [A,B,file,secs="40",cfg="1,3,1,100,100,0,0"]=process.argv.slice(2);
const b=fs.readFileSync(file); // raw E-AC-3: frames by frmsiz
const NP="openjoc_wasm_decoder_";
const mk=async f=>{const {instance:{exports:x}}=await WebAssembly.instantiate(fs.readFileSync(f),{env:{openjoc_wasm_clock_now_ms:()=>performance.now()}});const h=x[NP+"create_with_speaker_config"](...cfg.split(",").map(Number));if(!h)throw 1;x[NP+"enable_object_positions"](h);return{x,h,ms:0}};
const push=(d,u,i)=>{const t=performance.now(),{x,h}=d,p=x.openjoc_wasm_alloc(u.length);new Uint8Array(x.memory.buffer,p,u.length).set(u);const r=x[NP+"push_packet"](h,p,u.length,-(2n**63n),i?0:3);x.openjoc_wasm_dealloc(p,u.length);const o=[];if(r===-1)o.push("err");while(x[NP+"receive_pcm"](h)===1){o.push(new Float32Array(x.memory.buffer,x[NP+"pcm_ptr"](h),x[NP+"pcm_len"](h)).slice());x[NP+"consume_pcm"](h)}d.ms+=performance.now()-t;const l=x[NP+"object_positions_len"](h);const q=new Float64Array(x.memory.buffer,x[NP+"object_positions_ptr"](h),l).slice();x[NP+"clear_object_positions"](h);return[o,q]};
const a=await mk(A),c=await mk(B);let off=0,s=0,e=0,pk=0,pd=0,n=0,err=0;
for(let i=0;i<secs*31.25&&off<b.length;i++){const len=(((b[off+2]&7)<<8|b[off+3])+1)*2,u=b.subarray(off,off+len);off+=len;const[[...o1],q1]=push(a,u,i),[[...o2],q2]=push(c,u,i);if(o1.length!==o2.length)throw new Error("frames "+i);o1.forEach((v,k)=>{const w=o2[k];if(v==="err"||w==="err"){if(v!==w)throw 2;err++;return}if(v.length!==w.length)throw 3;for(let j=0;j<v.length;j++){const d=v[j]-w[j];s+=v[j]*v[j];e+=d*d;pk=Math.max(pk,Math.abs(d));n++}});if(q1.length!==q2.length)throw new Error("pos "+q1.length+" "+q2.length);q1.forEach((v,k)=>pd=Math.max(pd,Math.abs(v-q2[k])))}
console.log(cfg,"rel dB",(10*Math.log10(e/s)).toFixed(1),"peak",pk,"posdiff",pd,"samples",n,"err",err,"ms",a.ms|0,c.ms|0);
