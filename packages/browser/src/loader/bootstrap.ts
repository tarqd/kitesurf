// Copyright (c) 2026 Kitesurf Contributors
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// The worker's entry script. It is a classic script (not a module) for two reasons: only a
// classic worker has importScripts, which the shim uses to evaluate CJS bodies sloppily, and
// only it can install the message handler synchronously, before the init message can be lost.
// It keeps `importScripts` and the control port in its own closure; loaded code never sees them.
export const BOOTSTRAP_SOURCE = `(function(){
var imp=self.importScripts;
self.onmessage=function(event){
var init=event.data;
if(!init||typeof init!=="object"||init.type!=="ks-init")return;
self.onmessage=null;
var ctl=init.ctl;
import(init.shimUrl).then(function(shim){
return shim.__ksStart(init,imp).then(function(boot){
return import(init.mainUrl).then(function(ns){boot(ns);ctl.postMessage({type:"ready"});});
});
}).catch(function(e){
try{ctl.postMessage({type:"failed",message:String(e&&e.message||e)});}catch(_){}
});
};
})();
`;
