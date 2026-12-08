# Recovery plan

Last updated: 2026-12-07

This explains how to get CoolGames working again if something breaks. It covers the three things that can break: the data, the code, and the AWS setup.

## Known-good versions

| What | Value |
|---|---|
| Code | commit `c7b1f32` on `main` (per-user lists working) |
| Database | RDS snapshot `coolgames-db-2026-12-07` |

These two go together. The snapshot has the table layout this code expects. Older snapshots have `user_games.user_id` as a number, and today's code needs it to be `VARCHAR(64)` (see `backend/schema.sql`).

When you reach a new version you trust, take a new snapshot and write down the commit that goes with it, here.

## 1. Database

- **Automatic backups:** on, kept for 1 day. That is the longest the free plan allows.
- **Manual snapshots:** these do not expire. They stay until someone deletes them. Take one before any risky change.
- **Multi-AZ:** off. The database lives in one availability zone.

**Take a snapshot:** RDS console, Databases, `coolgames-db`, Actions, Take snapshot. Wait until it says `available`.

**Restore a snapshot:**
1. RDS console, Snapshots, select the snapshot, Actions, Restore snapshot.
2. Restoring makes a new database. Give it a new name, such as `coolgames-db-restored`, and use the same VPC, subnet group, and security group as the original.
3. When it is `available`, copy its endpoint into `DB_HOST` in `backend/start.sh`, commit, and push.
4. On `coolgames-private1-ec2`, in `~/cool-games-for-cool-kids`: `git pull`, then `sudo systemctl restart coolgames-api`.
5. Check the site (see the checklist at the end). Once it works, delete the old database so it stops costing money.

The restored data is exactly as it was when the snapshot was taken. Anything saved after that is lost.

## 2. Code

All code is in GitHub (`main`). Every version is saved there.

**Go back to the known-good version.** On `coolgames-private1-ec2`, in `~/cool-games-for-cool-kids`:
```
git fetch
git checkout c7b1f32
cd backend
npm install
sudo systemctl restart coolgames-api
```
On `coolgames-public1-ec2` and `coolgames-public2-ec2`, in `~/cool-games-for-cool-kids`, run `git fetch` and `git checkout c7b1f32`. The web servers only serve the frontend, so they do not need `npm` or a restart.

**Go forward again:** `git checkout main`, then `git pull`.

**Undo one bad commit and keep the history:** on a laptop, `git revert <bad commit>`, then `git push`. Then `git pull` on the three servers.

## 3. Infrastructure (AWS)

**Terraform** (`infra_terraform/`) builds and removes:
- the load balancer (ALB) and its HTTP and HTTPS listeners
- the NAT gateway and its Elastic IPs
- the routes from the private route tables to the NAT
- the Elastic IPs of the public web servers
- starting and stopping the EC2 instances

Terraform does **not** manage the database, security groups, the VPC and subnets, Secrets Manager, IAM, or Cognito.

To use it, follow `infra_terraform/README.md`: log in with `aws login --profile <your username>`, `cd` into `infra_terraform`, then run `terraform apply -auto-approve`.

**Known limits:**
- The Terraform state files are committed to git, and there is no shared remote state. Two people who run `terraform apply` from different copies can create duplicate NAT gateways or load balancers, which cost money. Before applying, check that nobody else has, and that no NAT gateway or ALB already exists.
- It cannot see everything already in AWS, so a first apply of anything new can duplicate it.

**Known gap: the backend server.** Neither Terraform nor an image covers `coolgames-private1-ec2`. If it is lost, it has to be rebuilt by hand: launch an instance in the same private subnet with the same security group and IAM role (the role lets it read Secrets Manager), install Node, clone the repo into `~/cool-games-for-cool-kids`, run `npm install` in `backend/`, recreate the `coolgames-api` systemd service (see section 4), and start it. The database and code are safe in this case, because they live in RDS and GitHub.

**Scripts** (`infra/up.sh`, `infra/down.sh`): create and delete the ALB, listeners, and Elastic IPs from the command line. `up.sh` is safe to run again.

## 4. Changes made by hand (not in Terraform or git)

If AWS is rebuilt from Terraform, these must be redone by hand.

| Change | Where |
|---|---|
| Private route tables `rtb-0d1372cc115fd105f` and `rtb-097a1c9f6a3222551` send `0.0.0.0/0` to NAT `nat-1d8d3ebafd353aa12` (they pointed at deleted NATs) | VPC route tables |
| Outbound HTTPS (port 443 to `0.0.0.0/0`) on `coolgames-backend-sg` (`sg-0bd9333f77c685fb1`), so the backend can reach Twitch, IGDB, and AWS APIs | EC2 security groups |
| `coolgames-api` systemd service on `coolgames-private1-ec2`. It runs `backend/start.sh` as `ec2-user` from `~/cool-games-for-cool-kids/backend`, starts at boot, and restarts on failure. The unit file is `/etc/systemd/system/coolgames-api.service` and is not in git. | `private1` |
| Table `user_games`: column `user_id` changed from a number to `VARCHAR(64)` (Cognito user id) | RDS database `coolgames` |
| Cognito user `jdk39@njit.edu`: password reset, display name set to `jdk39` | Cognito user pool |

**Secrets** (Secrets Manager): `coolgames-db-credentials` (database login) and `coolgames/igdb/API` (Twitch app credentials used for IGDB search). If the Twitch app behind those credentials is deleted, search stops until the secret is updated with new keys.

## After any recovery: check that it works

1. The site loads at the ALB address.
2. Signing in works.
3. Searching for a game returns results.
4. Saving a game to a list works, and a different account sees its own lists.
5. On `coolgames-private1-ec2`, `curl -s -w " %{http_code}\n" localhost:3000/api/lists` prints `{"error":"Please log in"} 401`.
