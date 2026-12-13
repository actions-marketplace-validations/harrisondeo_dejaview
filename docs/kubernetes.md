# Deploy Dejaview on Kubernetes

Run Dejaview as **one pod** in a Kubernetes cluster you already have. The
manifests are in [`deploy/kubernetes`](../deploy/kubernetes), ready to keep
in your infrastructure repository and apply with Kustomize, Argo CD or Flux.

[Back to the README](../README.md) · For Docker or Portainer instead: [Deploy Dejaview](self-hosting.md)

## What runs

```
Pod "dejaview" (1 replica)
├── migrate  (init container)  creates or updates the database tables, then stops
├── api                        the API and the review app, on port 3000
└── worker                     compares screenshots, and removes old builds once a day
```

Outside the pod, Dejaview needs a PostgreSQL database and an S3 bucket. There
is nothing else: no Redis, and no disk. The job queue is in PostgreSQL.

One pod is enough for a team. The worker only works when CI uploads a build,
and a build of a few hundred screenshots takes seconds.

## Requirements

| What | Details |
| --- | --- |
| Kubernetes | Any supported version. One namespace. An ingress controller with HTTPS |
| Image | `ghcr.io/harrisondeo/dejaview`. It is private: you need a GitHub token with `read:packages`. See [Build and publish the images](publishing-images.md) |
| PostgreSQL | Version 16, for example Amazon RDS. One database and a user that owns it. Dejaview creates its own tables, and a schema called `pgboss` for its job queue. A small instance is enough |
| S3 bucket | Private, for example `dejaview-screenshots`. No CORS, no lifecycle rule. See [Create the S3 bucket](../README.md#1-create-the-s3-bucket) and the [IAM policy](../README.md#permissions). An S3-compatible store such as MinIO also works |
| GitHub App | For sign-in, the pull request check and the comment. See [Create a GitHub App](../README.md#3-create-a-github-app-for-sign-in-and-checks) |
| Address | A public HTTPS address, for example `https://dejaview.example.com`. People open it in a browser, and GitHub Actions uploads screenshots to it |

### CPU and memory

Measured with 34 screenshots in a build. Full-page screenshots of long pages
need more memory in the worker, so its limit has room to spare.

| Container | Request | Limit | Measured |
| --- | --- | --- | --- |
| `migrate` | 50m CPU, 128 MiB | 512 MiB | Runs for a few seconds |
| `api` | 100m CPU, 128 MiB | 1 GiB | About 90 MiB |
| `worker` | 250m CPU, 256 MiB | 2 GiB | About 90 MiB idle, 155 MiB while it compares |

The containers write only to `/tmp` (an `emptyDir` of up to 512 MiB).

### Network

| From | To | Why |
| --- | --- | --- |
| Browsers, GitHub Actions | Dejaview (the ingress) | The review app, and uploads from CI. Allow requests of at least 25 MB |
| Browsers, GitHub Actions | The S3 bucket | Only with `STORAGE_LINKS=direct` (default): screenshots move through signed S3 links. With `proxy`, they go through Dejaview and S3 can stay private |
| The pod | PostgreSQL | Port 5432 |
| The pod | S3 | For AWS: `s3.<region>.amazonaws.com` on port 443 |
| The pod | `api.github.com`, `github.com` | Sign-in, access checks, the pull request check and comment |
| The pod | `token.actions.githubusercontent.com` | Checks the identity of GitHub Actions jobs that upload without a token |

## Deploy

### 1. Create the database

Create a PostgreSQL 18 database called `dejaview` and a user that owns it.

For Amazon RDS, use `sslmode=verify-full&sslrootcert=/app/certs/aws-rds-global-bundle.pem`
in `DATABASE_URL` (see step 4). The image includes Amazon's RDS CA
certificates at that path. Do not use `sslmode=require`: the database update
works with it, but the API and the worker then fail with
`unable to verify the first certificate`.

For another database with its own CA, put the CA certificate in a config map
(after you create the namespace in step 3). The pod mounts it at
`/etc/dejaview/db-ca.pem`:

```bash
kubectl -n dejaview create configmap dejaview-db-ca --from-file=db-ca.pem
```

Then use `sslrootcert=/etc/dejaview/db-ca.pem` instead.

### 2. Give the pod access to the bucket

On EKS, use an IAM role, not keys:

- **IRSA:** create a role with the [IAM policy](../README.md#permissions) that
  trusts the service account `dejaview` in the namespace `dejaview`. Put its ARN
  in the annotation in [`serviceaccount.yaml`](../deploy/kubernetes/serviceaccount.yaml).
- **EKS Pod Identity:** associate the role with the same service account.

Elsewhere, put `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in the secret
(step 4). For MinIO or another S3-compatible store, also set `S3_ENDPOINT` in
the config map.

### 3. Let the cluster pull the image

```bash
kubectl create namespace dejaview
kubectl -n dejaview create secret docker-registry ghcr \
  --docker-server=ghcr.io \
  --docker-username=<your GitHub user> \
  --docker-password=<token with read:packages>
```

The service account uses this secret (`imagePullSecrets` in
[`serviceaccount.yaml`](../deploy/kubernetes/serviceaccount.yaml)).

### 4. Create the secret

The secret holds the database address and the keys. See
[`secret.example.yaml`](../deploy/kubernetes/secret.example.yaml) for the
names. Create it with the tool you use for secrets (External Secrets, Sealed
Secrets, SOPS or Vault), or by hand:

```bash
kubectl -n dejaview create secret generic dejaview \
  --from-literal=DATABASE_URL='postgres://dejaview:<password>@<host>:5432/dejaview?sslmode=verify-full&sslrootcert=/app/certs/aws-rds-global-bundle.pem' \
  --from-literal=SESSION_SECRET="$(openssl rand -hex 32)" \
  --from-literal=GITHUB_CLIENT_SECRET='<from the GitHub App>' \
  --from-literal=GITHUB_APP_PRIVATE_KEY="$(base64 < app.private-key.pem | tr -d '\n')"
```

Keep `SESSION_SECRET` the same from then on: it encrypts the stored GitHub
sign-ins.

#### Sign in to RDS with IAM

To use IAM instead of a database password:

1. Turn on IAM database authentication for the RDS instance.
2. Let the database user sign in with IAM:
   ```sql
   GRANT rds_iam TO dejaview;
   ```
3. Give the pod's role `rds-db:connect` on
   `arn:aws:rds-db:<region>:<account>:dbuser:<DbiResourceId>/dejaview`.
4. Leave the password out of `DATABASE_URL`, and set two more settings:
   ```
   DATABASE_URL=postgres://dejaview@<host>:5432/dejaview?sslmode=verify-full&sslrootcert=/app/certs/aws-rds-global-bundle.pem
   DATABASE_IAM_AUTH=true
   AWS_REGION=<region>
   ```

Dejaview makes a new 15-minute login token for each database connection.
It will not start if `DATABASE_URL` has a password or does not check the
certificate.

### 5. Change the settings

Copy [`deploy/kubernetes`](../deploy/kubernetes) into your infrastructure
repository and change:

| File | What to change |
| --- | --- |
| [`configmap.yaml`](../deploy/kubernetes/configmap.yaml) | `PUBLIC_URL`, `GITHUB_CLIENT_ID`, `GITHUB_APP_ID`, `S3_BUCKET`, `AWS_REGION`. The other settings are in [Settings](../README.md#settings) |
| [`ingress.yaml`](../deploy/kubernetes/ingress.yaml) | The host, the TLS secret, and the ingress class. Keep an upload limit of at least 25 MB |
| [`kustomization.yaml`](../deploy/kubernetes/kustomization.yaml) | `newTag`: the image version, for example `sha-1a2b3c4`. The namespace, if not `dejaview` |

Put secret values only in the secret, never in the config map.

### 6. Apply

```bash
kubectl apply -k deploy/kubernetes
kubectl -n dejaview get pods
```

The pod shows `Init:0/1` while the database updates, then `2/2 Running`. The
logs of each part:

```bash
kubectl -n dejaview logs deploy/dejaview -c migrate   # "Migrations applied"
kubectl -n dejaview logs deploy/dejaview -c api       # "API listening on ..."
kubectl -n dejaview logs deploy/dejaview -c worker    # "Diff worker running"
```

Open your `PUBLIC_URL` and sign in.

### 7. Add projects and CI

1. In Dejaview, click **Add a project**, install the GitHub App on the
   repository, and click **Add**. Only repository admins can add one.
2. Copy the workflow Dejaview shows into the repository. It needs no secret.
   See [The Dejaview GitHub Action](github-action.md).

Without the web app:

```bash
kubectl -n dejaview exec deploy/dejaview -c api -- dejaview-server create-project web-app my-org/web-app main
```

## Update Dejaview

1. Take a database snapshot.
2. Change `newTag` in `kustomization.yaml`, and apply.

The old pod stops before the new one starts, so only one version uses the
database at a time. The database update runs in the new pod by itself.
Dejaview is down for less than a minute. A CI upload during that minute
fails: run the job again.

## Back up

- **Database:** your provider's snapshots, for example RDS automated backups.
- **Screenshots:** turn on versioning, or AWS Backup, for the bucket.

Restore both from the same time. A database without its screenshots shows
broken images.

## Good to know

- Keep `replicas: 1`. With more pods, each would update the database at the
  same time.
- The containers run as a non-root user (1000), with a read-only file system
  and no Linux capabilities. They meet the Kubernetes **restricted** Pod
  Security Standard.
- The API checks `/health` for its probes. The worker has no port.
- On shutdown, the worker finishes the comparison it is doing. The pod allows
  60 seconds for this.
- Builds older than `RETENTION_DAYS` (default 30) are removed once a day. See
  [Old builds and screenshots](../README.md#old-builds-and-screenshots).

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `ImagePullBackOff` | Create the `ghcr` secret with a token that has `read:packages` (step 3) |
| The pod stays in `Init`, or `migrate` restarts | Read `kubectl -n dejaview logs deploy/dejaview -c migrate`. It names a missing setting, or says why it cannot reach the database |
| `Missing setting X` | Add `X` to the config map or the secret, and apply again |
| `unable to verify the first certificate` | Use `sslmode=verify-full&sslrootcert=/app/certs/aws-rds-global-bundle.pem` (step 1) |
| `AccessDenied` from S3 | The role or keys need the [IAM policy](../README.md#permissions) on the bucket. With IRSA, check the annotation and the role's trust policy |
| `Could not reach ...` during upload | CI cannot reach that address. If it is the S3 bucket, set `STORAGE_LINKS: proxy` in the config map |
| `413` during upload | Raise the ingress upload limit to at least 25 MB |
| Sign-in fails | The GitHub App's callback URL must be `<PUBLIC_URL>/auth/callback`, and `PUBLIC_URL` must match the ingress host |

For problems with projects, checks and comments, see
[Troubleshooting in Deploy Dejaview](self-hosting.md#troubleshooting): they are
the same on Kubernetes.
