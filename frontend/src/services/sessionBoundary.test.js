import assert from 'node:assert/strict';
import { test } from 'node:test';
import axios from 'axios';

test('guest assistant sign-in reply survives without a spurious session refresh', async () => {
  const stored = new Map(); let refreshes = 0;
  globalThis.window = { localStorage: { getItem: key => stored.get(key) || null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) }, dispatchEvent: () => {} };
  const { default: API, resetAuthSession } = await import('./urlApi.js');
  const original = API.defaults.adapter, refresh = axios.defaults.adapter;
  try {
    resetAuthSession(null);
    const data = { code: 'AUTH_REQUIRED', message: 'Sign in to view your subscription.' };
    API.defaults.adapter = async config => { throw { config, response: { status: 401, data } }; };
    axios.defaults.adapter = async () => { refreshes++; throw Error('Unexpected refresh'); };
    await assert.rejects(API.post('/assistant/v2/chat', {}), error => error.response.data === data);
    assert.equal(refreshes, 0);
  } finally { API.defaults.adapter = original; axios.defaults.adapter = refresh; resetAuthSession(null); delete globalThis.window; }
});

test('a refresh started by the previous account cannot restore its token or replay requests after account switching',async()=>{
  const stored=new Map();
  globalThis.window={localStorage:{getItem:key=>stored.get(key)||null,setItem:(key,value)=>stored.set(key,value),removeItem:key=>stored.delete(key)},dispatchEvent:()=>{}};
  const {default:API,resetAuthSession,getAccessToken}=await import('./urlApi.js');
  const oldApiAdapter=API.defaults.adapter,oldAdapter=axios.defaults.adapter;
  let releaseRefresh,notifyStarted,calls=0;
  const started=new Promise(resolve=>{notifyStarted=resolve;});
  axios.defaults.adapter=async config=>{notifyStarted();return new Promise(resolve=>{releaseRefresh=()=>resolve({status:200,statusText:'OK',config,headers:{},data:{data:{accessToken:'old-account-refreshed'}}});});};
  API.defaults.adapter=async config=>{calls++;throw {config,response:{status:401}};};
  try {
    resetAuthSession('old-account');
    const pending=API.get('/urls/me').catch(error=>error);
    await started;
    resetAuthSession('new-account');
    releaseRefresh();
    await pending;
    assert.equal(getAccessToken(),'new-account');
    assert.equal(calls,1);

    let releaseSuccess, startedSuccess;
    const successStarted = new Promise(resolve => { startedSuccess = resolve; });
    API.defaults.adapter = config => { startedSuccess(); return new Promise(resolve => { releaseSuccess = () => resolve({status:200,statusText:'OK',headers:{},config,data:{privateData:'previous-account-only'}}); }); };
    resetAuthSession('previous-account');
    const previousResult = API.get('/urls/me').catch(error => error);
    await successStarted;
    resetAuthSession('current-account');
    releaseSuccess();
    const blockedResponse = await previousResult;
    assert.equal(blockedResponse.code,'ERR_CANCELED');
    assert.equal(blockedResponse.data,undefined);
  } finally {API.defaults.adapter=oldApiAdapter;axios.defaults.adapter=oldAdapter;delete globalThis.window;}
});

test('incorrect password confirmation keeps the active session without refreshing or signing out', async () => {
  const stored = new Map();let refreshes = 0, events = 0;
  globalThis.window = { localStorage: { getItem: key => stored.get(key) || null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) }, dispatchEvent: () => { events++; } };
  const { default: API, resetAuthSession, getAccessToken } = await import('./urlApi.js');
  const apiAdapter = API.defaults.adapter, refreshAdapter = axios.defaults.adapter;
  try {
    resetAuthSession('current-settings-session');
    API.defaults.adapter = async config => { throw { config, response: { status: 401, data: { code: 'CURRENT_PASSWORD_INVALID' } } }; };
    axios.defaults.adapter = async () => { refreshes++; throw Error('Refresh should not be attempted'); };
    await assert.rejects(API.post('/auth/change-password', {}));
    assert.equal(refreshes, 0);assert.equal(events, 0);assert.equal(getAccessToken(), 'current-settings-session');
  } finally { API.defaults.adapter = apiAdapter;axios.defaults.adapter = refreshAdapter;resetAuthSession(null);delete globalThis.window; }
});
