# VM deployment and PM2

The backend repository is checked out on the VM at `/opt/nodeapp/repo`, owned by
`ubuntu`. Public GitHub read access is sufficient; no personal access token or
GitHub write credential is installed on the server.

Connect through Lightsail's **Connect using SSH** terminal. Deploy a branch:

```sh
sudo salah-time-deploy main
# Or a different branch that has been pushed to origin:
sudo salah-time-deploy YOUR_BRANCH
```

For a branch already committed on the VM, use `sudo salah-time-deploy main --local`
to deploy without fetching GitHub. This was used for initial setup while the
GitHub repository was empty and publishing permissions were being corrected.

The default command fetches GitHub, switches the VM checkout, fast-forwards the selected
branch, installs production dependencies into a separate release, applies the
idempotent schema, restarts PM2, and checks health. Local uncommitted changes and
branch divergence stop deployment. Application files come from the selected
commit, not from the laptop's working tree. Concurrent deployments are blocked.

The running release is `/opt/nodeapp/current`, a symlink into
`/opt/nodeapp/releases`. Changing branches in the checkout does not alter the
running application until deployment succeeds. If application startup or health
fails, the previous application release is restored. Database changes are not
reverted; back up MySQL before schema changes. Old releases are retained for
manual recovery and should be pruned when no longer needed.

View the checkout and deployed release:

```sh
cd /opt/nodeapp/repo
git branch --show-current
git log -1 --oneline
readlink -f /opt/nodeapp/current
```

PM2 commands use the dedicated `nodeapp` user and PM2 home:

```sh
sudo salah-time-pm2 status
sudo salah-time-pm2 logs salah-time --lines 100
sudo salah-time-pm2 restart salah-time
sudo salah-time-pm2 monit
```

Use Ctrl+C to stop viewing logs or the monitor. Log rotation keeps seven daily
rotations and checks size at each rotation run. `pm2-runtime` runs one forked
process, with a 250 MB restart threshold and graceful shutdown. The threshold is
checked periodically; it is not a strict memory limit.

systemd starts PM2 after MySQL on boot and reloads the environment files when
restarted. The old direct Node.js `nodeapp.service` is disabled. After changing
root-owned configuration, restart the PM2 service to load the new values:

```sh
sudoedit /etc/nodeapp.env
sudo systemctl restart pm2-nodeapp
sudo systemctl status pm2-nodeapp --no-pager
curl -fsS http://127.0.0.1:3000/health
```

Secrets remain outside the checkout in `/etc/nodeapp.env`,
`/etc/nodeapp-aws.env`, and `/etc/nodeapp-api.env`. Keep the ignored Postman local
environment and infrastructure `.dev-api-token` off GitHub.

For a fresh VM that has already been bootstrapped and has those environment
files installed, the one-time setup command is:

```sh
sudo bash /opt/nodeapp/repo/ops/setup-vm.sh main
```

`setup-vm.sh` installs PM2 7.1.2, the service, log rotation, and the deploy helper.
The repository is public; if it becomes private, configure a repository-scoped,
read-only deploy key instead of copying personal GitHub credentials to the VM.
