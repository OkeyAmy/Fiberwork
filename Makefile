-include Makefile.harness

.PHONY: up down logs migrate build test clean-md smoke demo

up:
	docker compose -f infra/docker-compose.yml up -d
	@echo "Waiting for postgres and fiber-hub..."

down:
	docker compose -f infra/docker-compose.yml down

logs:
	docker compose -f infra/docker-compose.yml logs -f

migrate:
	pnpm db:migrate

build:
	pnpm build

test:
	pnpm test

clean-md:
	@if [ -x ./scripts/clean-md.sh ]; then ./scripts/clean-md.sh --check; else echo "scripts/clean-md.sh not present"; fi

smoke:
	./infra/scripts/smoke-fiber.sh

demo:
	pnpm --filter @fiberpay/api start
