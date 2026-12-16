import {join,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url));
const estc=process.env.ESTC_ROOT;
if(!estc)throw Error('ESTC_ROOT required');
const {createComToolRunner}=await import(pathToFileURL(join(estc,'src','comtool-compat.mjs')).href);
const COM=createComToolRunner({leaseWaitMs:5000});
const artifact=join(root,'dist','ESPAK-demo.accel.jsx').replace(/\\/g,'/');
const hash=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const legacy=join(process.env.LOCALAPPDATA,'espack','ESB64Native_v2.dll');
const v3=join(process.env.LOCALAPPDATA,'espack','v3','ESB64Native_v3.dll');
const old=hash(legacy),receipt=JSON.parse(readFileSync(join(root,'vendor','esb64-provenance.json'),'utf8'));
const code=[
'var g=$.global,names=["ESON","ESON_JSON2","ESB64","ESB64_JSON2","ESPAK","ESPACK","__ESPAK_LIBRARIES__","atob","btoa","JSON"],saved=[],i;',
'for(i=0;i<names.length;i++)saved[i]=[Object.prototype.hasOwnProperty.call(g,names[i]),g[names[i]]];',
'var oldJSON=g.JSON,oldParse=oldJSON&&oldJSON.parse,oldStringify=oldJSON&&oldJSON.stringify,folders=ExternalObject.searchFolders;',
'try { for(i=0;i<names.length-1;i++)g[names[i]]=void 0;',
'$.evalFile(new File('+JSON.stringify(artifact)+'));',
'var p=g.ESPAK,eson=g.ESON,b64=g.ESB64;var a=eson.parse("{\\"x\\":[1,2]}");a.x.push(3);',
'var out={host:app.version,version:p.version,accel:p.config.accel.version,mode:p.mode(),nativeEnabled:eson.capabilities()["native"].enabled,codec:b64.atob("SGVsbG8=")==="Hello",fresh:eson.parse("{\\"x\\":[1,2]}").x.length===2,registry:p.libraryList()};',
'$.evalFile(new File('+JSON.stringify(artifact)+'));out.dedup=p===g.ESPAK&&eson===g.ESON&&b64===g.ESB64;return out;',
'} finally {try {if(g.ESON&&g.ESON!==saved[0][1])g.ESON.disableNativeGate();}catch(e){}ExternalObject.searchFolders=folders;for(i=names.length-1;i>=0;i--){try{if(saved[i][0])g[names[i]]=saved[i][1];else delete g[names[i]];}catch(e){}}if(oldJSON){oldJSON.parse=oldParse;oldJSON.stringify=oldStringify;}}'
].join('\n');
try{const st=await COM.run(['status']);if(!st.ok)throw Error('host unavailable');const r=await COM.run(['eval','--code',code],{timeoutMs:60000});console.log(JSON.stringify(r));const x=r.result;if(!r.ok||x.version!=='0.5.1'||x.accel!=='3'||x.mode!=='native'||!x.nativeEnabled||!x.codec||!x.fresh||!x.dedup)throw Error('composition qualification failed');if(hash(legacy)!==old||hash(v3)!==receipt.dllSHA256)throw Error('cache identity mismatch');console.log('ESPACK 0.5.1 LIVE PASS');}finally{await COM.close()}
