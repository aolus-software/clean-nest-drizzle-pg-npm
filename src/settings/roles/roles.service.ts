import {
	ForbiddenException,
	Injectable,
	NotFoundException,
	UnprocessableEntityException,
} from "@nestjs/common";
import { CreateRoleDto } from "./dto/create-role.dto";
import { UpdateRoleDto } from "./dto/update-role.dto";
import { DatatableType, PaginationResponse } from "@common";
import {
	RoleDetail,
	RoleList,
	RoleRepository,
	UserInformation,
	UserRepository,
	db,
	permissions_table,
	roles_table,
} from "@repositories";
import { and, eq, inArray, not } from "drizzle-orm";
import { I18nService } from "nestjs-i18n";
import { CacheService, UserCache } from "@common";

@Injectable()
export class RolesService {
	constructor(
		private readonly i18n: I18nService,
		private readonly cacheService: CacheService,
	) {}

	/* Drops the cached identity of every user holding this role. A role's
	   permission set is part of what AuthStrategy caches per user, so changing
	   or deleting the role has to invalidate all of its holders — not just the
	   caller who made the change. */
	private async invalidateRoleHolders(roleId: string): Promise<void> {
		const userIds = await UserRepository().findIdsByRole(roleId);
		await this.cacheService.delMany(userIds.map(UserCache));
	}

	async create(
		actor: UserInformation,
		createRoleDto: CreateRoleDto,
	): Promise<void> {
		this.assertNotSuperuserName(createRoleDto.name);
		await this.assertCanGrant(actor, createRoleDto.permissionIds);

		const isNameExists = await db.query.roles.findFirst({
			where: eq(roles_table.name, createRoleDto.name),
			columns: { id: true },
		});

		if (isNameExists) {
			throw new UnprocessableEntityException({
				message: this.i18n.t("message.role.name_exists"),
				error: {
					name: [this.i18n.t("message.role.name_exists")],
				},
			});
		}

		const permissionExists = await db.query.permissions.findMany({
			where: inArray(permissions_table.id, createRoleDto.permissionIds),
			columns: { id: true },
		});

		if (permissionExists.length !== createRoleDto.permissionIds.length) {
			throw new UnprocessableEntityException({
				message: this.i18n.t("message.role.permissions_invalid"),
				error: {
					permissionIds: [this.i18n.t("message.role.permissions_invalid")],
				},
			});
		}

		await db.transaction(async (tx) => {
			await RoleRepository().create(createRoleDto, tx);
		});
	}

	async findAll(
		queryParam: DatatableType,
	): Promise<PaginationResponse<RoleList>> {
		return await RoleRepository().findAll(queryParam);
	}

	async findOne(id: string): Promise<RoleDetail> {
		const role = await RoleRepository().findOne(id);
		if (!role) {
			throw new NotFoundException(this.i18n.t("message.role.not_found"));
		}

		return role;
	}

	async update(
		actor: UserInformation,
		id: string,
		updateRoleDto: UpdateRoleDto,
	): Promise<void> {
		const RoleExist = await RoleRepository().findOne(id);
		if (!RoleExist) {
			throw new NotFoundException(this.i18n.t("message.role.not_found"));
		}

		this.assertNotSuperuserName(RoleExist.name);
		this.assertNotSuperuserName(updateRoleDto.name);
		await this.assertCanGrant(actor, updateRoleDto.permissionIds);

		const isNameExists = await db.query.roles.findFirst({
			where: and(
				not(eq(roles_table.id, id)),
				eq(roles_table.name, updateRoleDto.name),
			),
			columns: { id: true },
		});

		if (isNameExists) {
			throw new UnprocessableEntityException({
				message: this.i18n.t("message.role.name_exists"),
				error: {
					name: [this.i18n.t("message.role.name_exists")],
				},
			});
		}

		const permissionExists = await db.query.permissions.findMany({
			where: inArray(permissions_table.id, updateRoleDto.permissionIds),
			columns: { id: true },
		});

		if (permissionExists.length !== updateRoleDto.permissionIds.length) {
			throw new UnprocessableEntityException({
				message: this.i18n.t("message.role.permissions_invalid"),
				error: {
					permissionIds: [this.i18n.t("message.role.permissions_invalid")],
				},
			});
		}

		await db.transaction(async (tx) => {
			await RoleRepository().update(id, updateRoleDto, tx);
		});

		await this.invalidateRoleHolders(id);
	}

	async remove(id: string): Promise<void> {
		const role = await RoleRepository().findOne(id);
		if (!role) {
			throw new NotFoundException(this.i18n.t("message.role.not_found"));
		}
		this.assertNotSuperuserName(role.name);

		/* Collected before the delete — the join rows are gone afterwards. */
		const userIds = await UserRepository().findIdsByRole(id);

		await db.transaction(async (tx) => {
			await RoleRepository().delete(id, tx);
		});

		await this.cacheService.delMany(userIds.map(UserCache));
	}

	/* Superuser status is decided by the role name, so the superuser role is
	   fixed: it cannot be created a second time, renamed, edited or deleted
	   through the API, and no other role can take its name. */
	private assertNotSuperuserName(name: string): void {
		if (name.trim().toLowerCase() === "superuser") {
			throw new ForbiddenException(
				this.i18n.t("message.role.superuser_protected"),
			);
		}
	}

	/* A non-superuser holding role:create / role:update can only put
	   permissions they hold themselves into a role, so the role endpoints
	   cannot be used to escalate their own access. */
	private async assertCanGrant(
		actor: UserInformation,
		permissionIds: string[],
	): Promise<void> {
		if (actor.roles.some((role) => role.name === "superuser")) {
			return;
		}
		if (permissionIds.length === 0) {
			return;
		}

		const granted = await db
			.select({ name: permissions_table.name })
			.from(permissions_table)
			.where(inArray(permissions_table.id, permissionIds));

		if (granted.some(({ name }) => !actor.permissions.includes(name))) {
			throw new ForbiddenException(
				this.i18n.t("message.role.permission_not_held"),
			);
		}
	}
}
