(() => {
  const choiceKey='pburls-demo-consent';
  const status=document.getElementById('tracking-status');
  const allow=document.getElementById('allow'),decline=document.getElementById('decline'),stop=document.getElementById('stop');
  let allowed=false,loading=false,stopped=false;
  const readChoice=()=>{try{return sessionStorage.getItem(choiceKey);}catch{return null;}};
  const saveChoice=value=>{try{sessionStorage.setItem(choiceKey,value);}catch{/* Consent can still work on this page. */}};
  function cleanToken(){const url=new URL(location.href);url.searchParams.delete('_pbv');history.replaceState(history.state,'',url);}
  function render(){allow.disabled=loading||allowed||stopped;decline.disabled=loading;stop.hidden=!allowed;}
  async function enable(){
    if(loading||allowed||stopped)return;
    if(navigator.globalPrivacyControl||navigator.doNotTrack==='1'){status.textContent='Your browser privacy preference disables destination tracking.';return;}
    loading=true;render();
    try{
      if(!window.PBUrlsTracking)await new Promise((resolve,reject)=>{
        const script=document.createElement('script');script.src=new URL('/api/tracking/script.js',document.body.dataset.platform).href;
        script.onload=resolve;script.onerror=()=>{script.remove();reject(Error('Could not load the tracker. Check that the local backend is running.'));};document.head.appendChild(script);
      });
      allowed=window.PBUrlsTracking.start();
      saveChoice('granted');
      status.textContent=allowed?'Analytics enabled for this attributed session. Browse and interact, then check PBUrls Analytics.':'Consent saved, but no valid attributed session is available. Open the tracked short link again.';
    }catch(error){status.textContent=error.message;}finally{loading=false;render();}
  }
  function disable(){
    const wasStarted=allowed;window.PBUrlsTracking?.stop();allowed=false;stopped=Boolean(window.PBUrlsTracking);saveChoice('denied');cleanToken();render();
    status.textContent=wasStarted?'Tracking stopped. Previously received measurements remain in the report. Open the short link again to start a new session.':'Analytics declined. No new destination measurements will be sent.';
  }
  allow.addEventListener('click',()=>void enable());decline.addEventListener('click',disable);stop.addEventListener('click',disable);
  document.getElementById('goal').addEventListener('click',()=>{
    const message=document.getElementById('goal-status');
    if(!allowed){message.textContent='No goal was sent. A valid attributed session and analytics consent are required.';return;}
    window.PBUrlsTracking.goal('demo_signup');message.textContent='Demo goal reported. No real account or payment was created.';
  });
  if(readChoice()==='granted')void enable();else if(readChoice()==='denied'){status.textContent='Analytics is declined for this tab. You can allow it on a fresh short-link visit.';}
})();
