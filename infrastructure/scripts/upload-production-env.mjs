#!/usr/bin/env node
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readProductionFile, productionPlan, parseProductionText, renderProductionText } from './production-config.mjs';

try {
  const { values: args } = parseArgs({ options: { file: {type:'string',default:'.env.production'}, region:{type:'string'}, prefix:{type:'string'}, tier:{type:'string',default:'Standard'}, apply:{type:'boolean',default:false}, 'dry-run':{type:'boolean',default:false} } });
  if (args.apply && args['dry-run']) throw Error('Choose --apply or --dry-run');
  const values = readProductionFile(args.file), plan = productionPlan(values,{prefix:args.prefix,tier:args.tier});
  const region = args.region || values.AWS_REGION;
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region || '')) throw Error('Set AWS_REGION or --region');
  console.log(JSON.stringify({ mode:args.apply?'apply':'dry-run', region, parameters:plan.parameters.map(({name,bytes})=>({name,bytes})), monitoringWithoutLocalValues:plan.preserveMonitoring?'existing AWS parameter must remain unchanged':false }));
  if (args.apply) {
    const aws = extra => spawnSync('aws',[...extra,'--region',region,'--no-cli-pager'],{encoding:'utf8',stdio:['ignore','pipe','pipe'],windowsHide:true});
    // Before any writes, confirm omitted monitoring secrets already exist in AWS.
    if (plan.preserveMonitoring && aws(['ssm','get-parameter','--name',plan.prefix+'/observability-env','--query','Parameter.Name','--output','text']).status !== 0) throw Error('Cannot confirm existing observability-env; supply its values before uploading. No parameters changed.');
    // Preserve keys present only in the live runtime parameter. Do this read and
    // size validation before any writes; never print its decrypted contents.
    const runtime = plan.parameters.find(parameter => parameter.suffix === 'runtime-env');
    const current = aws(['ssm','get-parameter','--name',runtime.name,'--with-decryption','--output','json']);
    if (current.status === 0) {
      let previous;
      try { previous = parseProductionText(JSON.parse(current.stdout).Parameter.Value); }
      catch { throw Error('Existing runtime parameter could not be parsed safely. No parameters changed.'); }
      runtime.value = renderProductionText({ ...previous, ...parseProductionText(runtime.value) });
      runtime.bytes = Buffer.byteLength(runtime.value);
      if (runtime.bytes > (plan.tier === 'Standard' ? 4096 : 8192)) throw Error('Merged runtime parameter exceeds the selected tier. No parameters changed.');
    } else if (!current.stderr?.includes('ParameterNotFound')) throw Error('Cannot read existing runtime parameter safely. No parameters changed.');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(),'pburls-ssm-')), filename=path.join(directory,'request.json');
    try {
      for(const parameter of plan.parameters) {
        fs.writeFileSync(filename,JSON.stringify({Name:parameter.name,Type:'SecureString',Value:parameter.value,Overwrite:true,Tier:plan.tier}),{mode:0o600});
        if(aws(['ssm','put-parameter','--cli-input-json','file://'+filename.replaceAll('\\','/')]).status !== 0) throw Error(`AWS rejected ${parameter.suffix}; earlier parameters may have been updated. No secret output displayed.`);
        console.log('Updated '+parameter.name);
      }
    } finally { if(fs.existsSync(filename))fs.unlinkSync(filename);fs.rmdirSync(directory); }
  } else console.log('No AWS calls or changes. Add --apply only when ready to upload.');
} catch(error) { console.error(error instanceof SyntaxError?'Invalid production configuration syntax; no secret output displayed.':error.message);process.exitCode=1; }
