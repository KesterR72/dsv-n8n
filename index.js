#!/usr/bin/env node

import { program } from 'commander';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import figlet from 'figlet';
import gradient from 'gradient-string';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import net from 'net';
import updateNotifier from 'update-notifier';

// --- UPDATE NOTIFIER (Safe Boot) ---
try {
    const packageJson = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url)));
    updateNotifier({
        pkg: packageJson,
        updateCheckInterval: 1000 * 60 * 60 * 24 // Check once a day
    }).notify();
} catch (e) {
    // Silently ignore if package.json cannot be resolved due to OS symlink quirks
}

// --- DSV STYLING & UI HELPERS ---
function showBanner(text) {
    console.log('\n');
    console.log(gradient.pastel(figlet.textSync(text, { font: 'Slant' })));
    console.log('\n');
}

// --- SECURE DOCKER EXECUTION (Injection-Proof) ---
async function runDockerCommand(args, cwd) {
    return new Promise((resolve, reject) => {
        const child = spawn('docker', args, { cwd, stdio: 'ignore', windowsHide: true });
        child.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(`Docker command failed with code ${code}`));
        });
        child.on('error', err => reject(err));
    });
}

// --- REGISTRY MANAGEMENT (THE ROLODEX) ---
const homedir = os.homedir();
const registryDir = path.join(homedir, '.dsv-n8n');
const registryFile = path.join(registryDir, 'registry.json');

function initRegistry() {
    if (!fs.existsSync(registryDir)) fs.mkdirSync(registryDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(registryFile)) fs.writeFileSync(registryFile, JSON.stringify({ workspaces: {} }, null, 2), { mode: 0o600 });
}

function getRegistry() {
    initRegistry();
    return JSON.parse(fs.readFileSync(registryFile, 'utf8'));
}

function saveToRegistry(name, port, dirPath) {
    const reg = getRegistry();
    reg.workspaces[name] = { port, path: dirPath, addedAt: new Date().toISOString() };
    fs.writeFileSync(registryFile, JSON.stringify(reg, null, 2), { mode: 0o600 });
}

function removeFromRegistry(name) {
    const reg = getRegistry();
    if (reg.workspaces[name]) {
        delete reg.workspaces[name];
        fs.writeFileSync(registryFile, JSON.stringify(reg, null, 2), { mode: 0o600 });
    }
}

// --- CORE UTILS ---
function generatePassword() {
    return crypto.randomBytes(16).toString('hex');
}

async function checkPortAvailable(port) {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.once('error', () => resolve(false));
        server.once('listening', () => {
            server.close();
            resolve(true);
        });
        server.listen(port, '127.0.0.1');
    });
}

async function findOpenPort(startPort = 5678) {
    const reg = getRegistry();
    const claimedPorts = Object.values(reg.workspaces).map(w => parseInt(w.port));
    
    let port = startPort;
    while (claimedPorts.includes(port) || !(await checkPortAvailable(port))) {
        port++;
        if (port > 65535) throw new Error("No open ports available on this machine.");
    }
    return port;
}

function extractPortFromCompose(dirPath) {
    try {
        const dcContent = fs.readFileSync(path.join(dirPath, 'docker-compose.yml'), 'utf8');
        // Robust multiline regex that ignores commented-out lines (#) and handles optional quotes/host IPs
        const portMatch = dcContent.match(/^\s*-\s*["']?(?:[0-9\.]+?:)?(\d+):5678["']?/m);
        if (portMatch) return parseInt(portMatch[1]);
    } catch(e) {}
    return 'unknown';
}

// --- DOCKER ENGINE ---
async function isDockerRunning() {
    return new Promise((resolve) => {
        const child = spawn('docker', ['info'], { stdio: 'ignore', windowsHide: true });
        child.on('close', code => resolve(code === 0));
        child.on('error', () => resolve(false));
    });
}

async function bootWorkspace(name, targetPath) {
    const s = p.spinner();
    s.start('Checking Docker engine status...');

    if (!(await isDockerRunning())) {
        s.stop('Docker check complete.');
        p.log.warn(pc.yellow('Docker is not currently running.'));
        p.note('Please launch Docker Desktop manually, wait 15 seconds, and run dsv-n8n start again.', 'Quick Fix');
        process.exit(1);
    }

    s.message(`Igniting containers for '${name}'...`);
    try {
        await runDockerCommand(['compose', 'up', '-d'], targetPath);
        
        const reg = getRegistry();
        let port = reg.workspaces[name]?.port || extractPortFromCompose(targetPath);

        s.stop(pc.green(`Workspace '${name}' is operational in the background!`));
        
        p.note(
            `Click or copy: ${pc.cyan(`http://localhost:${port}`)}\n\n` +
            `Docker is running in detached mode. You can safely close this terminal.\n` +
            `${pc.dim(`(If the page doesn't load immediately, the n8n database is still booting. Just wait 30s and refresh.)`)}`, 
            'Access your workspace'
        );

        process.exit(0);

    } catch (error) {
        s.stop(pc.red(`Failed to start workspace.`));
        p.log.error(error.message);
        process.exit(1);
    }
}


// --- COMMANDS ---

program
    .name('dsv-n8n')
    .description('A CLI tool to simplify n8n Docker Compose setups and local management')
    .version('1.0.0');

// 1. INIT COMMAND
program
    .command('init <name>')
    .description('Initialize a new n8n Docker Compose workspace')
    .action(async (name) => {
        showBanner('DSV Forge');
        p.intro(pc.bgCyan(pc.black(` Initializing Workspace: ${name} `)));

        if (!/^[a-zA-Z0-9-_]+$/.test(name)) {
            p.cancel(pc.red(`Invalid workspace name. Please use only letters, numbers, dashes, and underscores.`));
            process.exit(1);
        }

        const reg = getRegistry();
        if (reg.workspaces[name]) {
            p.cancel(pc.red(`Workspace name '${name}' is already in use at ${reg.workspaces[name].path}`));
            process.exit(1);
        }
        
        const targetDir = path.join(process.cwd(), name);
        
        try {
            fs.mkdirSync(targetDir);
        } catch (error) {
            if (error.code === 'EEXIST') {
                p.cancel(pc.red(`Folder '${name}' already exists here.`));
                process.exit(1);
            }
            throw error;
        }
        
        const s = p.spinner();
        s.start('Scanning for available ports...');
        
        let port;
        try {
            port = await findOpenPort(5678);
        } catch (error) {
            s.stop(pc.red('Port scan failed.'));
            p.cancel(error.message);
            process.exit(1);
        }
        
        s.message(`Port locked: ${pc.yellow(port)}`);

        s.message('Generating Lightweight SQLite Architecture...');
        fs.mkdirSync(path.join(targetDir, 'n8n_data'));

        const encryptionKey = generatePassword();

        const envContent = `
# Generated by DSV-n8n
# Modern n8n uses a built-in SQLite DB for local speed and User Management for Auth.
N8N_DIAGNOSTICS_ENABLED=false
N8N_VERSION_NOTIFICATIONS_ENABLED=false
WEBHOOK_URL=http://localhost:${port}
GENERIC_TIMEZONE=Africa/Lagos
N8N_ENCRYPTION_KEY=${encryptionKey}
        `.trim();

        const dockerComposeContent = `
services:
  n8n:
    container_name: ${name}-n8n
    image: n8nio/n8n:latest
    restart: always
    ports:
      - "${port}:5678"
    environment:
      - N8N_DIAGNOSTICS_ENABLED=\${N8N_DIAGNOSTICS_ENABLED}
      - N8N_VERSION_NOTIFICATIONS_ENABLED=\${N8N_VERSION_NOTIFICATIONS_ENABLED}
      - WEBHOOK_URL=\${WEBHOOK_URL}
      - GENERIC_TIMEZONE=\${GENERIC_TIMEZONE}
      - N8N_ENCRYPTION_KEY=\${N8N_ENCRYPTION_KEY}
    volumes:
      - ./n8n_data:/home/node/.n8n
        `.trim();

        const gitignoreContent = `.env\nn8n_data/\n`;

        fs.writeFileSync(path.join(targetDir, '.env'), envContent, { mode: 0o600 });
        fs.writeFileSync(path.join(targetDir, 'docker-compose.yml'), dockerComposeContent);
        fs.writeFileSync(path.join(targetDir, '.gitignore'), gitignoreContent);
        
        saveToRegistry(name, port, targetDir);
        
        s.stop(pc.green('Workspace structure built successfully.'));

        p.outro(`Time to build workflows.`);
        
        await bootWorkspace(name, targetDir);
    });

// 2. LIST COMMAND
program
    .command('list')
    .description('View all tracked workspaces')
    .action(() => {
        showBanner('DSV Fleet');
        const reg = getRegistry();
        const keys = Object.keys(reg.workspaces);
        
        if (keys.length === 0) {
            p.log.info('No workspaces found in memory.');
            process.exit(0);
        }

        p.intro(pc.bgMagenta(pc.black(' Active Workspaces ')));

        keys.forEach(key => {
            const ws = reg.workspaces[key];
            const exists = fs.existsSync(ws.path);
            
            if (exists) {
                console.log(`  ${pc.green('●')} ${pc.bold(key)}  [Port: ${pc.yellow(ws.port)}]`);
                console.log(`    └─ ${pc.dim(ws.path)}\n`);
            } else {
                console.log(`  ${pc.red('●')} ${pc.bold(pc.red(key))}  [MISSING - Folder moved or deleted]`);
                console.log(`    └─ ${pc.dim(ws.path)}\n`);
            }
        });
        p.outro();
        process.exit(0);
    });

// 3. INFO COMMAND
program
    .command('info <name>')
    .description('Fetch secure credentials and details for a workspace')
    .option('-s, --show-key', 'Reveal the plaintext encryption key in the terminal')
    .action((name, options) => {
        const reg = getRegistry();
        
        if (!reg.workspaces[name]) {
            p.log.error(`Workspace '${name}' not found in memory.`);
            process.exit(1);
        }

        const ws = reg.workspaces[name];
        
        if (!fs.existsSync(ws.path)) {
            p.log.error(`Workspace folder is missing. Was it moved from ${ws.path}?`);
            process.exit(1);
        }

        p.intro(pc.bgCyan(pc.black(` Vault Details: ${name} `)));

        const envPath = path.join(ws.path, '.env');
        let encryptionKey = pc.dim('N/A (Legacy or Missing .env)');
        
        if (!fs.existsSync(envPath)) {
            p.log.warn(pc.yellow(`No .env file found in '${name}'. This appears to be a legacy profile.`));
        } else {
            const envContent = fs.readFileSync(envPath, 'utf8');
            const match = envContent.match(/N8N_ENCRYPTION_KEY=(.*)/);
            if (match) {
                encryptionKey = options.showKey 
                    ? pc.bold(match[1]) 
                    : pc.dim('******** (Hidden. Use --show-key to reveal)');
            }
        }
        
        console.log(`  ${pc.cyan('Directory:')}  ${ws.path}`);
        console.log(`  ${pc.cyan('Port:')}       ${ws.port}`);
        console.log(`  ${pc.cyan('Local URL:')}  http://localhost:${ws.port}\n`);

        console.log(`  ${pc.yellow('--- Workspace Security ---')}`);
        console.log(`  ${pc.dim('Authentication:')} Managed securely in the n8n Web UI.`);
        console.log(`  ${pc.dim('Encryption Key:')} ${encryptionKey}`);
        console.log(`  ${pc.dim('Database:')}       Lightweight Local SQLite`);
        console.log(`  ${pc.dim('Data Path:')}      ${path.join(ws.path, 'n8n_data')}\n`);
        
        p.outro();
        process.exit(0);
    });

// 4. UNINSTALL (CLEAN SWEEP)
program
    .command('uninstall')
    .description('Clear memory registry and submit exit feedback')
    .action(async () => {
        p.intro(pc.bgRed(pc.black(' Registry Purge ')));
        p.log.warn(pc.yellow('This command does NOT uninstall the NPM package.'));
        p.log.warn(pc.yellow('It clears your dsv-n8n memory registry entirely.'));
        
        const confirm = await p.confirm({
            message: 'Proceed with registry wipe?',
            initialValue: false
        });

        if (p.isCancel(confirm) || !confirm) {
            p.cancel('Uninstall aborted.');
            process.exit(0);
        }

        const reg = getRegistry();
        const keys = Object.keys(reg.workspaces);
        
        if (keys.length > 0) {
            const stopContainers = await p.confirm({
                message: 'Would you like to safely stop all tracked containers before wiping memory?',
                initialValue: true
            });

            if (!p.isCancel(stopContainers) && stopContainers) {
                const s = p.spinner();
                s.start('Shutting down active containers...');
                for (const key of keys) {
                    const ws = reg.workspaces[key];
                    if (fs.existsSync(ws.path)) {
                        try {
                            await runDockerCommand(['compose', 'stop'], ws.path);
                        } catch(e) {}
                    }
                }
                s.stop(pc.green('All tracked containers safely stopped.'));
            }
        }

        const feedback = await p.text({
            message: 'Quick question before you go: What could we have done better? (Press Enter to skip)',
            placeholder: 'Feedback...'
        });

        if (fs.existsSync(registryFile)) fs.unlinkSync(registryFile);
        
        p.log.success('Registry cleared.');
        p.note('To completely remove this tool from your PC, run:\nnpm uninstall -g dsv-n8n', 'Final Step');
        p.outro();
        process.exit(0);
    });

// 5. START COMMAND
program
    .command('start [name]')
    .description('Boot up Docker containers for a workspace')
    .action(async (name) => {
        p.intro(pc.bgCyan(pc.black(' System Ignition ')));
        const reg = getRegistry();
        let targetPath = process.cwd();
        let wsName = name;

        if (name && !reg.workspaces[name]) {
            p.log.warn(pc.yellow(`No '${name}' workspace detected in memory.`));
            p.note(`Did you move it? Navigate to its folder using 'cd' and just run 'dsv-n8n start'.`, 'Fix');
            p.outro();
            process.exit(1);
        }

        if (!name) {
            if (!fs.existsSync(path.join(targetPath, 'docker-compose.yml'))) {
                p.log.error('No docker-compose.yml found in this directory.');
                p.outro();
                process.exit(1);
            }
            
            const isTracked = Object.values(reg.workspaces).find(w => w.path === targetPath);
            wsName = Object.keys(reg.workspaces).find(k => reg.workspaces[k].path === targetPath) || path.basename(targetPath);
            
            if (!isTracked) {
                const track = await p.confirm({
                    message: 'Found an untracked workspace here. Track it in memory?',
                    initialValue: true
                });
                
                if (!p.isCancel(track) && track) {
                    const adoptedPort = extractPortFromCompose(targetPath);
                    saveToRegistry(wsName, adoptedPort, targetPath);
                    p.log.success(`Added '${wsName}' to memory.`);
                }
            }
        } else {
            targetPath = reg.workspaces[name].path;
        }

        await bootWorkspace(wsName, targetPath);
    });

// 6. STOP COMMAND
program
    .command('stop [name]')
    .description('Pause active workspace containers to save RAM')
    .action(async (name) => {
        p.intro(pc.bgMagenta(pc.black(' System Shutdown ')));
        const reg = getRegistry();
        
        if (name === 'all') {
            const keys = Object.keys(reg.workspaces);
            for (const key of keys) {
                const ws = reg.workspaces[key];
                if (fs.existsSync(ws.path)) {
                    p.log.info(`Stopping '${key}'...`);
                    try {
                        await runDockerCommand(['compose', 'stop'], ws.path);
                        p.log.success(`'${key}' stopped.`);
                    } catch(e) {
                        p.log.warn(pc.yellow(`Could not stop '${key}'.`));
                    }
                }
            }
            p.outro('Global stop complete.');
            process.exit(0);
        }

        let targetPath = process.cwd();
        let wsName = name;

        if (name) {
            if (!reg.workspaces[name]) {
                p.log.error(`Workspace '${name}' not found in registry.`);
                process.exit(1);
            }
            targetPath = reg.workspaces[name].path;
        } else {
            if (!fs.existsSync(path.join(targetPath, 'docker-compose.yml'))) {
                p.log.error('No docker-compose.yml found here. Run inside a workspace folder or specify a name.');
                process.exit(1);
            }
            wsName = Object.keys(reg.workspaces).find(k => reg.workspaces[k].path === targetPath) || path.basename(targetPath);
        }

        const s = p.spinner();
        s.start(`Stopping containers for '${wsName}'...`);
        try {
            await runDockerCommand(['compose', 'stop'], targetPath);
            s.stop(pc.green(`Workspace '${wsName}' successfully paused.`));
        } catch (error) {
            s.stop(pc.red(`Failed to stop '${wsName}'.`));
        }
        p.outro();
        process.exit(0);
    });

// 7. DELETE COMMAND
program
    .command('delete <name>')
    .description('Completely destroy a workspace and its data')
    .action(async (name) => {
        p.intro(pc.bgRed(pc.black(' Danger Zone ')));
        const reg = getRegistry();
        
        if (!reg.workspaces[name]) {
            p.log.error(`Workspace '${name}' not found in memory.`);
            p.outro();
            process.exit(1);
        }

        const ws = reg.workspaces[name];
        
        p.log.warn(pc.red(`You are about to PERMANENTLY delete '${name}'.`));
        p.log.warn(pc.red(`This will destroy all workflows, credentials, and local files.`));
        
        const confirm = await p.confirm({
            message: `Are you absolutely sure you want to delete '${name}'?`,
            initialValue: false
        });

        if (p.isCancel(confirm) || !confirm) {
            p.cancel('Delete aborted. Your workspace is safe.');
            process.exit(0);
        }

        const s = p.spinner();
        s.start(`Destroying '${name}'...`);

        try {
            if (fs.existsSync(ws.path)) {
                await runDockerCommand(['compose', 'down', '-v'], ws.path);
                
                const targetCompose = path.join(ws.path, 'docker-compose.yml');
                const targetEnv = path.join(ws.path, '.env');
                const targetGitignore = path.join(ws.path, '.gitignore');
                const targetData = path.join(ws.path, 'n8n_data');
                
                if (fs.existsSync(targetCompose)) fs.unlinkSync(targetCompose);
                if (fs.existsSync(targetEnv)) fs.unlinkSync(targetEnv);
                if (fs.existsSync(targetGitignore)) fs.unlinkSync(targetGitignore);
                if (fs.existsSync(targetData)) fs.rmSync(targetData, { recursive: true, force: true });
                
                try {
                    if (fs.readdirSync(ws.path).length === 0) {
                        fs.rmdirSync(ws.path);
                    }
                } catch(e) {}
            }
            
            removeFromRegistry(name);
            s.stop(pc.green(`Workspace '${name}' has been completely removed.`));

        } catch (error) {
            s.stop(pc.red(`Error during deletion.`));
            
            // Linux/Mac specific error handler for Docker Root Volume locks
            if (error.code === 'EPERM' || error.code === 'EACCES') {
                p.log.warn(pc.yellow(`Docker locked some files in 'n8n_data' (Root ownership).`));
                p.note(`To finish deleting, run: sudo rm -rf "${ws.path}"`, 'Linux/macOS Fix');
            } else {
                console.log(pc.dim(error.message));
            }
        }
        p.outro();
        process.exit(0);
    });

// 8. ABOUT COMMAND
program
    .command('about')
    .description('Learn about my origins')
    .action(() => {
        showBanner('DSV n8n');
        p.intro(pc.bgCyan(pc.black(' About Me ')));
        console.log(`  "I am a simple CLI built to make n8n Docker Compose setups seamless and eliminate port collisions."`);
        console.log(`\n  I was built at DataScience Ville to help you build fast and locally.`);
        console.log(`  My mission is to simplify n8n local setups so you can focus on building automation workflows instead of writing .env files.`);
        p.note(`https://datascienceville.com/dsv-n8n`, 'Read my full manifesto at');
        p.outro();
        process.exit(0);
    });

// 9. TROUBLESHOOT COMMAND
program
    .command('troubleshoot')
    .description('Get help with common errors and Docker issues')
    .action(() => {
        p.intro(pc.bgMagenta(pc.black(' Troubleshooting & Anticipated Errors ')));
        
        console.log(pc.yellow(`  1. ERROR: "[!] WARN: Docker is not currently running."`));
        console.log(pc.dim(`     Cause: Docker Desktop isn't running in the background.`));
        console.log(pc.dim(`     Fix: Open Docker Desktop manually from your Start Menu, wait 15 seconds, and try again.\n`));

        console.log(pc.yellow(`  2. ERROR: "bind: address already in use" or "port is already allocated"`));
        console.log(pc.dim(`     Cause: A rogue background Docker container is hogging your assigned port.`));
        console.log(pc.dim(`     Fix: Run 'dsv-n8n stop all' to kill rogue containers, then start your workspace again.\n`));

        console.log(pc.yellow(`  3. ERROR: "[-] ERROR: Folder '<name>' already exists here."`));
        console.log(pc.dim(`     Cause: You tried to initialize a workspace using a folder name that is already taken.`));
        console.log(pc.dim(`     Fix: Choose a different workspace name or delete the existing folder.\n`));

        p.note(`https://datascienceville.com/dsv-n8n`, 'Need more help? Visit the official docs');
        p.outro();
        process.exit(0);
    });

// Custom help text injected at the end of standard command list
program.addHelpText('after', `
${pc.magenta('=== TROUBLESHOOTING ===')}
Hitting errors? Run ${pc.cyan('dsv-n8n troubleshoot')} for common fixes and workarounds.
`);

program.parse(process.argv);

if (!process.argv.slice(2).length) {
    program.outputHelp();
}