import { Injectable } from '@nestjs/common';
import type { Member, Organization, Prisma } from '../../../generated/prisma-mongo';
import { mongoClient } from '../../mongo.client';

@Injectable()
export class OrganizationRepository {
  private readonly client = mongoClient;

  findBySlug(slug: string): Promise<Organization | null> {
    return this.client.organization.findUnique({ where: { slug } });
  }

  findById(id: string): Promise<Organization | null> {
    return this.client.organization.findUnique({ where: { id } });
  }

  create(data: Prisma.OrganizationCreateInput): Promise<Organization> {
    return this.client.organization.create({ data });
  }
}

@Injectable()
export class MemberRepository {
  private readonly client = mongoClient;

  findByUser(userId: string): Promise<Member[]> {
    return this.client.member.findMany({ where: { userId } });
  }

  findByUserAndOrg(userId: string, organizationId: string): Promise<Member | null> {
    return this.client.member.findFirst({ where: { userId, organizationId } });
  }

  listByOrg(organizationId: string): Promise<Member[]> {
    return this.client.member.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'asc' },
    });
  }

  create(data: Prisma.MemberCreateInput): Promise<Member> {
    return this.client.member.create({ data });
  }

  delete(id: string): Promise<Member> {
    return this.client.member.delete({ where: { id } });
  }
}
