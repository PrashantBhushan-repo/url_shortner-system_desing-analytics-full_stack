import { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { Copy, Check, Eye, EyeOff, Loader2, Plus } from 'lucide-react';
import API from '../../services/urlApi';
import { API_BASE_URL } from '../../services/apiConfig';
import { mcpClientConfig } from '../../services/developerConfig';
import { DeveloperHero, DeveloperNotice, DeveloperCode, DeveloperEmpty } from './DeveloperSettingsUI';

const platforms = [
  { id: 'claude', name: 'Claude Desktop', type: 'Local · stdio', file: 'claude_desktop_config.json' },
  { id: 'cursor', name: 'Cursor', type: 'Local · stdio', file: '.cursor/mcp.json' },
  { id: 'remote', name: 'Remote agent', type: 'Remote · SSE', file: 'SSE connection settings' },
];
const prompts = [
  { title: 'Understand your traffic', text: 'Analyze my summer-sale link. Compare human and bot clicks, and summarize the top traffic sources.' },
  { title: 'Create a campaign link', text: 'Create a short link for https://example.com/summer with alias summer-sale and generate its QR code.' },
  { title: 'Review link health', text: 'Check my workspace for links with failed health checks or approaching expiration dates.' },
  { title: 'Get help with setup', text: 'Explain how to set up a custom domain and use UTM parameters with PBUrls.' },
];

export default function McpSettings() {
  const [platform, setPlatform] = useState('claude'), [path, setPath] = useState('');
  const [apiKey, setApiKey] = useState(''), [showKey, setShowKey] = useState(false), [generating, setGenerating] = useState(false);
  const [error, setError] = useState(''), [success, setSuccess] = useState(''), [copied, setCopied] = useState(null);
  const [tools, setTools] = useState([]), [loadingTools, setLoadingTools] = useState(true), [catalogError, setCatalogError] = useState('');
  const current = platforms.find(item => item.id === platform);
  const loadCatalog = useCallback(async () => {
    setLoadingTools(true);setCatalogError('');
    try { const response = await API.get('/v1/mcp/info');setTools(Array.isArray(response.data?.tools) ? response.data.tools : []); }
    catch { setCatalogError('The tool catalog could not be loaded. You can still prepare your configuration.'); }
    finally { setLoadingTools(false); }
  }, []);
  useEffect(() => { const timer = setTimeout(() => { void loadCatalog(); }, 0);return () => clearTimeout(timer); }, [loadCatalog]);
  const generate = async () => {
    if (generating) return;setGenerating(true);setError('');setSuccess('');
    try {
      const response = await API.post('/api-keys', { label: `MCP · ${current.name}` });
      if (!response.data?.apiKey) throw Error('No API key was returned. Check the API key list before trying again.');
      setApiKey(response.data.apiKey);setShowKey(false);setSuccess('MCP key generated. Copy your configuration and store the key safely; it is not saved in this browser.');
    } catch (err) { setError(err.response?.data?.message || err.message || 'Unable to generate an MCP key.'); }
    finally { setGenerating(false); }
  };
  const config = key => mcpClientConfig({ platform, path, apiKey: key, apiBase: API_BASE_URL, origin: window.location.origin });
  const copy = async (text, id) => {
    try { await navigator.clipboard.writeText(text);setCopied(id);setTimeout(() => setCopied(null), 2000); }
    catch { setError('Copy is unavailable. Select the configuration or prompt and copy it manually.'); }
  };
  const copyConfiguration = () => {
    if (platform !== 'remote' && !path.trim()) { setError('Enter the full local bridge path before copying this configuration.');return; }
    setError('');void copy(config(apiKey), 'config');
  };
  return <div className="dev-settings">
    <DeveloperHero number="03" eyebrow="AI & MCP integration" title="Your workspace. In your AI tools." meta="Local stdio · Remote SSE">Connect a compatible AI client to your links, analytics and product guides through the Model Context Protocol. Choose a connection method and prepare your client configuration below.</DeveloperHero>
    <DeveloperNotice>{success}</DeveloperNotice><DeveloperNotice error>{error}</DeveloperNotice>
    <section className="dev-panel" aria-labelledby="mcp-connection-title"><div className="dev-panel-head"><div><h4 id="mcp-connection-title">Configure a connection</h4><p>Choose the client you want to use with PBUrls.</p></div></div><div className="dev-panel-body">
      <div className="dev-tabs" role="tablist" aria-label="MCP client">{platforms.map(item => <button type="button" role="tab" aria-selected={platform === item.id} aria-controls="mcp-client-panel" key={item.id} onClick={() => { setPlatform(item.id);setCopied(null); }}><strong>{item.name}</strong><span>{item.type}</span></button>)}</div>
      <div id="mcp-client-panel" role="tabpanel" aria-label={`${current.name} configuration`} style={{ display: 'grid', gap: 20 }}>
        {platform !== 'remote' && <label className="dev-field" htmlFor="mcp-bridge-path">Local bridge path<input id="mcp-bridge-path" value={path} onChange={event => setPath(event.target.value)} placeholder="Full path to backend/bin/pburls-mcp.js" spellCheck={false} /><small>Use the absolute path to your local PBUrls checkout. Install the backend dependencies and configure its environment before starting the bridge.</small></label>}
        <label className="dev-field" htmlFor="mcp-api-key">PBUrls API key<div className="dev-input-actions"><input id="mcp-api-key" type={showKey ? 'text' : 'password'} value={apiKey} onChange={event => { setApiKey(event.target.value.trim());setSuccess(''); }} placeholder="Paste an existing key, or generate one below" autoComplete="off" spellCheck={false} /><button className="dev-icon-button" type="button" aria-label={showKey ? 'Hide MCP API key' : 'Show MCP API key'} onClick={() => setShowKey(value => !value)}>{showKey ? <EyeOff size={15} /> : <Eye size={15} />}</button></div><small>{apiKey ? 'Copying the configuration includes your full API key. Keep the saved configuration private.' : 'The preview uses a placeholder until you add a key.'}</small></label>
        <div className="dev-form-row"><button type="button" className="dev-button" onClick={generate} disabled={generating}>{generating ? <Loader2 size={14} className="dev-spin" /> : <Plus size={14} />}{generating ? 'Generating…' : 'Generate MCP key'}</button><Link className="dev-button" to="/settings/api-keys">Manage API keys</Link></div>
        <DeveloperCode title={current.file} value={config(apiKey && !showKey ? '••••••••••••••••••••••••' : apiKey)} copied={copied === 'config'} onCopy={copyConfiguration} />
        <ol className="dev-steps">{platform === 'remote' ? <><li><strong>Use the endpoint</strong><p>Choose an MCP client that supports the legacy SSE transport.</p></li><li><strong>Add authentication</strong><p>Set the x-api-key request header to your PBUrls key. The endpoint URL does not contain the key.</p></li><li><strong>Connect and review</strong><p>Connect to the server and review the available tools in your client before using them.</p></li></> : <><li><strong>Prepare the bridge</strong><p>Install Node.js and the PBUrls backend dependencies. Enter the full bridge path above.</p></li><li><strong>Add your configuration</strong><p>{platform === 'claude' ? 'Merge this entry into your Claude Desktop MCP configuration.' : 'Merge this entry into the mcpServers object in .cursor/mcp.json.'}</p></li><li><strong>Reload your client</strong><p>Restart or reload the MCP connection, then check that PBUrls tools appear.</p></li></>}</ol>
      </div>
    </div></section>
    <section aria-labelledby="mcp-prompts-title"><div className="dev-section-heading"><div><h4 id="mcp-prompts-title">A few ways to get started</h4><p>Copy a prompt and adjust it to your own links.</p></div></div><div className="dev-prompt-grid">{prompts.map((prompt, index) => <article className="dev-prompt" key={prompt.title}><div className="dev-prompt-top"><h5>{prompt.title}</h5><button className="dev-icon-button" type="button" aria-label={`Copy prompt: ${prompt.title}`} onClick={() => copy(prompt.text, `prompt-${index}`)}>{copied === `prompt-${index}` ? <Check size={14} /> : <Copy size={14} />}</button></div><p>{prompt.text}</p></article>)}</div></section>
    <details className="dev-panel dev-catalog"><summary>Explore available tools {loadingTools ? '' : `(${tools.length})`}</summary>{loadingTools ? <div className="dev-panel-body"><DeveloperEmpty loading title="Loading the tool catalog…" /></div> : catalogError ? <div className="dev-panel-body"><DeveloperNotice error onRetry={loadCatalog}>{catalogError}</DeveloperNotice></div> : <div className="dev-catalog-list">{tools.map(tool => <div className="dev-catalog-item" key={tool.name}><code>{tool.name}</code><p>{tool.description}</p></div>)}<p className="dev-helper">Tools are advertised by the server. Availability and permitted actions depend on your account and plan.</p></div>}</details>
  </div>;
}
