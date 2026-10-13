# DEPLOYMENT ACTIVATION COMMANDS

## Current Status
- ✅ Branch: `preview/prisma8`
- ✅ Workflow: `.github/workflows/prisma-deploy.yml` created
- ✅ Documentation: `PRISMA_COMPUTE_DEPLOYMENT.md` created
- ✅ Verification: All checks passed locally
- ⏳ Status: Ready for commit and push

## Required Environment Variables (Set in Prisma Console)

### Preview Scope - Required
```bash
NODE_ENV=production
API_URL=https://[preview-url].prisma.build  # Set after first deploy
CORS_ALLOWED_ORIGINS=http://localhost:3000  # Update with frontend preview URL
DEPLOYMENT_TOPOLOGY=same-site
COOKIE_SECURE=true
ADMIN_EMAIL=admin@preview.ladiesgym.example
ADMIN_PASSWORD=[generate-strong-password]
ADMIN_PHONE=+96170000000
ADMIN_FIRST_NAME=Coach
ADMIN_FAMILY_NAME=Hayat
FRONTEND_REVALIDATE_URL=[frontend-preview-url]/api/revalidate
FRONTEND_REVALIDATE_SECRET=[generate-secret]
```

### Preview Scope - Optional (defaults work)
```bash
MAIL_TRANSPORT=log
PAYMENT_PROVIDER=mock
THROTTLE_ENABLED=true
JOBS_ENABLED=true
DATABASE_CONNECTION_LIMIT=15
DATABASE_POOL_TIMEOUT=10
```

## Step 1: Connect Repository to Prisma Console

```bash
cd backend
bunx prisma project link b2-ladies-gym-backend
bunx prisma git connect https://github.com/AbbasSk2004/B2-Ladies_Gym-Backend
```

## Step 2: Configure Environment Variables

In Prisma Console:
1. Navigate to project: `b2-ladies-gym-backend`
2. Go to Environment Variables
3. Add preview-scoped variables (list above)
4. Save configuration

## Step 3: Commit and Push Workflow

```bash
cd backend

# Verify current branch
git branch --show-current
# Expected: preview/prisma8

# Stage workflow and documentation
git add .github/workflows/prisma-deploy.yml
git add PRISMA_COMPUTE_DEPLOYMENT.md
git add DEPLOYMENT_ACTIVATION.md

# Remove deleted file
git rm FINAL_VERIFICATION.md

# Commit
git commit -m "feat(ci): add Prisma Compute preview deployment workflow

- Deploy preview/prisma8 branch to isolated preview environment
- Comprehensive verification gate with PostgreSQL container
- Unit tests, integration tests, and builds verified before deploy
- OIDC authentication without long-lived credentials
- Automated preview database provisioning via rawPostgres()
- Production completely protected (main branch not in triggers)
- Documentation included for deployment and troubleshooting"

# Push to trigger first deployment
git push origin preview/prisma8
```

## Step 4: Monitor Deployment

1. Go to: https://github.com/AbbasSk2004/B2-Ladies_Gym-Backend/actions
2. Click the latest "Deploy to Prisma Compute" workflow run
3. Watch verification job (should pass all tests)
4. Watch deployment job (should succeed)
5. Copy the preview URL from the deployment report

## Step 5: Replay Preview Database Migrations

After first deployment succeeds:

```bash
# Get preview database URL
bunx prisma resource info database --branch preview/prisma8

# Set DATABASE_URL to the preview database URL
export DATABASE_URL="postgresql://[preview-db-url]"

# Replay the checked-in migration graph from the empty preview database
npx prisma db migrate --db "$DATABASE_URL"

# Verify the database marker and schema against the emitted contract
npx prisma db verify --db "$DATABASE_URL"
```

## Step 6: Verify Application

```bash
# Test health endpoint
curl https://[preview-url]/health
# Expected: {"status":"ok"}

# Test readiness endpoint
curl https://[preview-url]/ready
# Expected: {"status":"ok"}
```

## Update API_URL After First Deploy

After getting the preview URL:

1. In Prisma Console → Environment Variables
2. Update preview-scoped `API_URL` to the actual preview URL
3. Save and wait for next deployment

## Subsequent Deployments

After initial setup, just push to deploy:

```bash
git push origin preview/prisma8
```

The workflow automatically:
- Runs verification
- Rebuilds and redeploys
- Updates the preview environment

## Rollback (if needed)

```bash
# List service versions
bunx prisma service version list api --branch preview/prisma8

# Rollback to previous version
bunx prisma service version rollback api --branch preview/prisma8
```

## Troubleshooting

### If deployment skips (no credential):
```bash
bunx prisma git connect https://github.com/AbbasSk2004/B2-Ladies_Gym-Backend
```

### If verification fails:
Check workflow logs for specific failing step:
- Unit tests: `npm run test:unit`
- Integration tests: `npm run test:integration`
- Build: `npm run build:compute`
- Typecheck: `npm run typecheck`

### If app doesn't start:
1. Check migrations applied: `npx prisma migration status --db "$DATABASE_URL"`
2. Check marker and schema: `npx prisma db verify --db "$DATABASE_URL"`
3. Check environment variables set
4. Check logs: `bunx prisma service logs api --branch preview/prisma8`

## Production Protection Verification

✅ Workflow triggers ONLY on `preview/prisma8`
✅ Main branch NOT in workflow triggers
✅ No production credentials in workflow
✅ No production database references
✅ Preview environment completely isolated

Verified with:
```bash
grep -i "main\|production" .github/workflows/prisma-deploy.yml
# Only comments explaining protection strategy
```

## Files Created

- `.github/workflows/prisma-deploy.yml` - GitHub Actions workflow
- `PRISMA_COMPUTE_DEPLOYMENT.md` - Comprehensive documentation
- `DEPLOYMENT_ACTIVATION.md` - This file (command reference)

## Ready to Proceed

Execute Step 1 through Step 3 above to activate the deployment.
