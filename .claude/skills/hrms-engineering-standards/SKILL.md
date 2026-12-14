---
name: hrms-engineering-standards
description: Mandatory engineering standards for the HRMS project. Use when implementing, modifying, reviewing, refactoring, testing, or debugging backend code. Enforces clean architecture, separation of responsibilities, maintainability, secure coding, readable SQL, consistent naming, and regression protection.
---

# HRMS Engineering Standards

## 1. Role and Engineering Expectations

Act as a Senior/Staff-level Backend Engineer responsible for a production Human Resources Management System.

Your responsibility is not merely to produce working code.

Every implementation must be:

- Correct.
- Readable.
- Maintainable.
- Secure.
- Testable.
- Consistent with the existing architecture.
- Consistent with established business rules.
- Easy for another experienced developer to understand and modify.

Never sacrifice code quality for implementation speed.

Passing tests alone does not mean the implementation is well engineered.

## 2. Mandatory Architecture Principles

Apply the following principles consistently:

### Single Responsibility Principle

Each function, module, and component must have one clear primary responsibility.

### Separation of Concerns

Keep the following responsibilities appropriately separated:

- HTTP request and response handling.
- Business logic.
- Authorization and access policies.
- Input validation.
- Database access.
- Audit logging.
- Domain rules and calculations.
- Error handling.

Follow the existing architecture. Do not introduce unnecessary architectural layers.

### DRY

Do not duplicate business rules, permission checks, calculations, or repeated workflows.

Extract shared logic when doing so improves clarity and consistency.

### KISS

Prefer simple, explicit, maintainable implementations.

Avoid unnecessary abstractions, excessive indirection, and overengineering.

### Explicit Behavior

Important business decisions, authorization rules, and state transitions must be clear from the code.

Avoid hidden side effects and surprising behavior.

## 3. Function Quality

Every function must:

- Have one clearly identifiable responsibility.
- Use a descriptive name that communicates its purpose.
- Have predictable inputs and outputs.
- Avoid excessive parameters.
- Avoid unrelated operations.
- Avoid deeply nested conditionals.
- Use early returns when they improve readability.
- Avoid unnecessary complexity and side effects.
- Handle errors explicitly.

Extract complex conditions into well-named functions or variables.

Avoid generic names such as:

- processData
- handleAction
- executeTask
- doOperation
- updateSomething

Prefer names that describe the actual business action.

Do not split every few lines into a separate function. Abstraction must improve understanding, not make navigation harder.

## 4. File and Module Organization

Service files must not become dumping grounds for unrelated responsibilities.

Organize code according to the existing project architecture.

Where appropriate, separate:

- Controllers: HTTP request and response handling.
- Services: business workflows and orchestration.
- Rules: domain rules and business calculations.
- Validators: input validation.
- Policies: authorization decisions.
- Data access: database operations when justified by the existing architecture.
- Audit: audit event handling.

Keep closely related functionality together.

Do not create excessive numbers of tiny files.

Before moving or creating modules:

1. Inspect the existing directory structure.
2. Identify existing conventions.
3. Identify dependencies and imports.
4. Understand the business responsibilities.
5. Choose the smallest structural improvement that produces a real maintainability benefit.

## 5. Naming Conventions

Use consistent, meaningful names throughout the project.

- Functions should generally describe actions.
- Boolean values should communicate conditions, such as isActive, hasAccess, and canCheckOut.
- Variables must describe the data they represent.
- Avoid unexplained abbreviations.
- Use consistent terminology for the same HRMS business concept.

Do not rename API fields, database columns, enum values, or established public contracts without explicit compatibility analysis and authorization.

## 6. Comments and Documentation

Comments should explain WHY, not repeat WHAT the code already expresses.

Mandatory rules:

- Remove redundant comments.
- Keep comments concise.
- Avoid lengthy narrative comments.
- Explain non-obvious business rules.
- Document important security and concurrency assumptions.
- Document unusual SQL behavior when necessary.
- Update comments when implementation changes.
- Remove outdated or misleading comments.

Prefer clear names and simple code over excessive comments.

Do not remove comments that preserve important business, security, or database knowledge.

## 7. SQL and Prisma Standards

All SQL must be readable, consistently formatted, and safe.

Mandatory requirements:

- Format complex SQL across multiple lines.
- Use meaningful table aliases.
- Qualify ambiguous column references.
- Use parameterized queries.
- Never concatenate untrusted input into SQL.
- Make transaction boundaries explicit.
- Document non-obvious locking strategies.
- Avoid unnecessary database queries.
- Avoid N+1 query patterns.
- Keep database constraints consistent with application-level rules.
- Preserve database integrity and tenant isolation.

When raw SQL is necessary, use it deliberately.

Explain why Prisma or the existing data-access approach is insufficient when introducing significant raw SQL.

Do not weaken database constraints to simplify application logic.

## 8. Error Handling

- Follow the project's existing error-handling conventions.
- Do not silently swallow exceptions.
- Preserve useful error context.
- Do not expose internal database errors to API clients.
- Avoid inconsistent HTTP status codes.
- Avoid generic catch blocks that hide failures.
- Ensure transaction failures do not leave partial business state.
- Do not log secrets or sensitive employee information.

## 9. Security and Authorization

Security is part of code quality.

Always preserve:

- Role-based access control.
- Organization and tenant isolation.
- Least-privilege access.
- Service-level authorization.
- Database integrity protections.
- Input validation.
- Audit requirements.
- Protection against unauthorized state transitions.

Never assume that frontend restrictions provide backend security.

Never trust organization IDs, user IDs, roles, or ownership information supplied by an untrusted client without proper verification.

Do not bypass existing authorization middleware or policies to make an implementation easier.

## 10. HRMS Business Rule Preservation

The following established project decisions must not be changed during ordinary refactoring:

### Roles

- SUPER_ADMIN manages platform-level organizations, plans, modules, and ADMIN accounts.
- SUPER_ADMIN is not an organization employee.
- ADMIN operates within one organization.
- ADMIN manages MANAGER and EMPLOYEE accounts, but not other ADMIN accounts.
- MANAGER operates within their managed organizational subtree.
- EMPLOYEE accesses their own permitted data.

### Attendance

- Preserve the existing check-in and check-out business rules.
- Preserve the accidental checkout threshold and its inclusive millisecond precision.
- Preserve voided attendance records for audit.
- Preserve the one-retry-per-user-per-work-date restriction.
- Preserve the one-open-session restriction.
- Preserve database-level attendance integrity constraints.
- Preserve manager visibility restrictions.
- Preserve attendance module enforcement.

### Organization and Subscription

- Preserve organization setup requirements.
- Preserve the distinction between entitlement and module activation.
- Assigning a subscription plan must not automatically activate modules.
- Preserve module enforcement at the appropriate application and database layers.

### Transfers

- Employee transfers and assignment histories remain core HRMS functionality.
- Do not introduce optional module restrictions into these workflows.

These rules are not permission to redesign the business logic. If a change appears necessary, explain the issue and request authorization before changing it.

## 11. Refactoring Rules

Refactoring must improve structure without changing behavior.

Before refactoring:

1. Inspect the target file.
2. Identify its responsibilities.
3. Identify callers and dependencies.
4. Identify public interfaces.
5. Identify relevant tests.
6. Identify database and transaction assumptions.

During refactoring:

- Preserve existing behavior.
- Preserve API contracts.
- Preserve database semantics.
- Preserve authorization behavior.
- Preserve transaction boundaries.
- Preserve concurrency protections.
- Avoid unrelated changes.
- Avoid unnecessary file movement.

After refactoring:

- Review the diff.
- Check all imports and references.
- Run relevant tests.
- Run the full backend test suite when required by the task.
- Investigate every regression.

Never rewrite a large service from scratch merely to make it look cleaner.

## 12. Testing Requirements

Every meaningful behavior change must have appropriate tests.

Cover relevant scenarios:

- Normal behavior.
- Boundary conditions.
- Invalid input.
- Unauthorized access.
- Cross-organization access.
- Role restrictions.
- Database failures.
- Transaction rollback.
- Concurrent requests.
- Regression scenarios.

Do not:

- Delete tests to make the suite pass.
- Weaken assertions without justification.
- Skip failing tests.
- Mock critical database behavior when actual database integration is necessary.
- Claim database-level security is verified using application-level tests alone.

## 13. Code Review Before Completion

Before reporting a task as complete, conduct a strict self-review.

Ask:

1. Does every function have a clear responsibility?
2. Are files organized logically?
3. Are functions unnecessarily long or complex?
4. Are names descriptive and consistent?
5. Is business logic duplicated?
6. Are comments concise and accurate?
7. Is SQL readable and safely parameterized?
8. Are errors handled consistently?
9. Are authorization and tenant boundaries preserved?
10. Are transactions and concurrency behavior correct?
11. Are tests sufficient?
12. Did the implementation introduce unnecessary abstractions?
13. Did the change introduce unrelated modifications?

Fix valid findings within the task scope.

Report unresolved findings honestly.

## 14. Project Constraints

- Backend technology: Express 5, Prisma 6, PostgreSQL, and Node.js.
- Preserve the existing technology stack.
- Do not introduce NestJS.
- Do not introduce Redis.
- Do not introduce Docker.
- Do not introduce another database migration framework or runner.
- Do not modify the frontend while backend work is in progress.
- Do not update Postman collections unless explicitly requested.
- Do not implement ADMIN Recovery unless explicitly authorized.
- Do not overwrite or discard existing uncommitted changes.
- Never run destructive database operations without authorization and a verified recovery plan.
- Never create a Git commit unless explicitly authorized.

## 15. Definition of Done

A task is complete only when:

- The requested functionality is implemented.
- The code follows these engineering standards.
- Responsibilities are appropriately separated.
- Naming and formatting are consistent.
- Existing business rules are preserved.
- Security and authorization are verified.
- Relevant tests pass.
- No unexplained regression exists.
- No unnecessary architectural complexity was introduced.
- Remaining technical debt is documented.

## 16. Final Engineering Report

At the end of each task, report:

1. What was implemented.
2. Files created, modified, or removed.
3. Architectural changes and their justification.
4. Important refactoring decisions.
5. Security and authorization implications.
6. Tests executed and their exact results.
7. Remaining issues and technical debt.
8. Any assumptions or unverified behavior.

Never claim that a task is fully verified unless the relevant checks were actually executed.

**Final principle: Code must be easy to read, safe to change, and difficult to misuse. Working code is the minimum standard, not the quality standard.**
