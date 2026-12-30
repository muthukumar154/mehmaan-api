/**
 * Sample listings and landmarks for the dev real-estate business "Nest Realty"
 * (slug nest-realty, created first in the Admin console). Only runs against a
 * database whose name ends in _dev. Safe to run again: listings are matched by code.
 *
 * Run: pnpm seed:nest-realty
 */
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { mongoClient } from '../../src/prisma/mongo.client';
import { codeKeyOf } from '../../src/realty/listings/listing-types';
import { toSqft } from '../../src/realty/units';

const SLUG = 'nest-realty';
const lakh = (value: number) => Math.round(value * 1_00_000 * 100);
const rupees = (value: number) => value * 100;
const pin = (lat: number, lng: number) => ({
  url: `https://maps.google.com/?q=${lat},${lng}`,
  lat,
  lng,
});

type Seed = {
  code: string;
  deal: 'sale' | 'rent';
  kind: 'flat' | 'house' | 'villa' | 'plot' | 'commercial';
  subtype?: string;
  title: string;
  description: string;
  price?: number;
  rent?: number;
  deposit?: number;
  maintenance?: number;
  builtUp?: number;
  carpet?: number;
  plot?: number;
  bhk?: number;
  bathrooms?: number;
  floor?: number;
  totalFloors?: number;
  facing?: string;
  furnishing?: 'unfurnished' | 'semi' | 'full';
  parking?: string;
  amenities?: string[];
  approvals?: string[];
  possession?: string;
  project?: string;
  builder?: string;
  locality: string;
  city: string;
  pincode: string;
  nearby?: string[];
  at: [number, number];
};

const LISTINGS: Seed[] = [
  {
    code: 'FL-101',
    deal: 'sale',
    kind: 'flat',
    title: '2BHK flat in Anna Nagar West',
    description:
      'Bright east-facing 2BHK near the Anna Nagar Tower park, close to schools and the metro.',
    price: lakh(85),
    builtUp: 1050,
    carpet: 870,
    bhk: 2,
    bathrooms: 2,
    floor: 3,
    totalFloors: 5,
    facing: 'East',
    furnishing: 'semi',
    parking: '1 covered car',
    amenities: ['Lift', 'Power backup', 'Security'],
    approvals: ['CMDA approved'],
    possession: 'ready',
    locality: 'Anna Nagar',
    city: 'Chennai',
    pincode: '600040',
    nearby: ['Anna Nagar West', 'Shenoy Nagar'],
    at: [13.085, 80.2101],
  },
  {
    code: 'FL-102',
    deal: 'rent',
    kind: 'flat',
    title: '2BHK for rent in Anna Nagar',
    description: 'Well-kept 2BHK for families, walking distance to Anna Nagar Tower. Pets allowed.',
    rent: rupees(24_000),
    deposit: rupees(1_50_000),
    maintenance: rupees(2_000),
    builtUp: 980,
    bhk: 2,
    bathrooms: 2,
    floor: 1,
    totalFloors: 4,
    facing: 'North',
    furnishing: 'semi',
    parking: '1 car',
    amenities: ['Lift', 'Security'],
    locality: 'Anna Nagar',
    city: 'Chennai',
    pincode: '600040',
    at: [13.0872, 80.2078],
  },
  {
    code: 'FL-103',
    deal: 'rent',
    kind: 'flat',
    title: '1BHK for rent in Velachery',
    description:
      'Compact furnished 1BHK near Phoenix Mall and Velachery MRTS, ideal for working professionals.',
    rent: rupees(16_000),
    deposit: rupees(80_000),
    builtUp: 620,
    bhk: 1,
    bathrooms: 1,
    floor: 2,
    totalFloors: 4,
    furnishing: 'full',
    parking: 'Bike',
    amenities: ['Power backup'],
    locality: 'Velachery',
    city: 'Chennai',
    pincode: '600042',
    nearby: ['Taramani', 'Guindy'],
    at: [12.9815, 80.218],
  },
  {
    code: 'FL-104',
    deal: 'sale',
    kind: 'flat',
    title: '3BHK apartment on OMR, Sholinganallur',
    description:
      'New 3BHK in a gated community with a pool and gym, 10 minutes from the IT corridor.',
    price: lakh(1.15 * 100),
    builtUp: 1480,
    carpet: 1210,
    bhk: 3,
    bathrooms: 3,
    floor: 9,
    totalFloors: 14,
    facing: 'East',
    furnishing: 'unfurnished',
    parking: '1 covered car',
    amenities: ['Swimming pool', 'Gym', 'Clubhouse', 'Lift', 'Power backup'],
    approvals: ['RERA TN/29/Building/0123/2026'],
    possession: '2027-06',
    project: 'Nest Horizon',
    builder: 'Horizon Builders',
    locality: 'Sholinganallur',
    city: 'Chennai',
    pincode: '600119',
    nearby: ['OMR', 'Perungudi', 'Navalur'],
    at: [12.901, 80.2279],
  },
  {
    code: 'FL-105',
    deal: 'sale',
    kind: 'flat',
    title: '2BHK flat in Whitefield',
    description:
      'Ready 2BHK close to ITPL and the Whitefield metro, in a community with a play area.',
    price: lakh(78),
    builtUp: 1180,
    carpet: 940,
    bhk: 2,
    bathrooms: 2,
    floor: 6,
    totalFloors: 12,
    facing: 'West',
    furnishing: 'semi',
    parking: '1 covered car',
    amenities: ['Gym', 'Lift', 'Children play area'],
    approvals: ['RERA PRM/KA/RERA/1251/446/PR/2025'],
    possession: 'ready',
    locality: 'Whitefield',
    city: 'Bengaluru',
    pincode: '560066',
    nearby: ['ITPL', 'Hoodi'],
    at: [12.9698, 77.75],
  },
  {
    code: 'FL-106',
    deal: 'rent',
    kind: 'flat',
    title: '3BHK for rent in Koramangala',
    description:
      'Spacious furnished 3BHK on a quiet road near Sony Signal, with cafes and offices nearby.',
    rent: rupees(55_000),
    deposit: rupees(3_00_000),
    maintenance: rupees(4_000),
    builtUp: 1600,
    bhk: 3,
    bathrooms: 3,
    floor: 2,
    totalFloors: 4,
    furnishing: 'full',
    parking: '2 cars',
    amenities: ['Lift', 'Power backup', 'Security'],
    locality: 'Koramangala',
    city: 'Bengaluru',
    pincode: '560034',
    nearby: ['HSR Layout', 'BTM Layout'],
    at: [12.9352, 77.6245],
  },
  {
    code: 'FL-107',
    deal: 'rent',
    kind: 'flat',
    subtype: 'PG',
    title: 'Co-living room in HSR Layout',
    description: 'Single room in a furnished co-living flat with meals, Wi-Fi and housekeeping.',
    rent: rupees(14_000),
    deposit: rupees(28_000),
    builtUp: 180,
    bhk: 1,
    bathrooms: 1,
    furnishing: 'full',
    amenities: ['Wi-Fi', 'Meals', 'Housekeeping'],
    locality: 'HSR Layout',
    city: 'Bengaluru',
    pincode: '560102',
    nearby: ['Koramangala', 'Agara'],
    at: [12.9116, 77.6474],
  },
  {
    code: 'HS-101',
    deal: 'sale',
    kind: 'house',
    title: 'Independent house in Porur',
    description: 'Two-floor 3BHK house on its own plot, with a terrace and space for two cars.',
    price: lakh(1.35 * 100),
    builtUp: 1950,
    plot: toSqft(1, 'ground'),
    bhk: 3,
    bathrooms: 3,
    totalFloors: 2,
    facing: 'North',
    furnishing: 'unfurnished',
    parking: '2 cars',
    approvals: ['DTCP approved'],
    possession: 'ready',
    locality: 'Porur',
    city: 'Chennai',
    pincode: '600116',
    nearby: ['Valasaravakkam', 'Ramapuram'],
    at: [13.0382, 80.1565],
  },
  {
    code: 'HS-102',
    deal: 'rent',
    kind: 'house',
    title: 'Independent house for rent in Tambaram',
    description: 'Ground-floor 2BHK portion with a garden, near Tambaram railway station.',
    rent: rupees(18_000),
    deposit: rupees(1_00_000),
    builtUp: 1100,
    bhk: 2,
    bathrooms: 2,
    floor: 0,
    totalFloors: 1,
    furnishing: 'unfurnished',
    parking: '1 car',
    locality: 'Tambaram',
    city: 'Chennai',
    pincode: '600045',
    at: [12.9249, 80.1],
  },
  {
    code: 'VL-101',
    deal: 'sale',
    kind: 'villa',
    title: '4BHK villa off Sarjapur Road',
    description: 'Gated villa community with a clubhouse; 4BHK with a private garden.',
    price: lakh(2.4 * 100),
    builtUp: 3200,
    plot: toSqft(2400, 'sqft'),
    bhk: 4,
    bathrooms: 4,
    totalFloors: 2,
    facing: 'East',
    furnishing: 'semi',
    parking: '2 covered cars',
    amenities: ['Clubhouse', 'Swimming pool', 'Security'],
    approvals: ['RERA PRM/KA/RERA/1251/308/PR/2024'],
    possession: 'ready',
    project: 'Nest Greens',
    locality: 'Sarjapur Road',
    city: 'Bengaluru',
    pincode: '560035',
    nearby: ['Dommasandra', 'Carmelaram'],
    at: [12.91, 77.687],
  },
  {
    code: 'PL-101',
    deal: 'sale',
    kind: 'plot',
    title: 'Residential plot near Guduvanchery',
    description: 'DTCP-approved plot in a gated layout with 30 ft roads, 5 minutes from GST Road.',
    price: lakh(32),
    plot: toSqft(10, 'cent'),
    facing: 'North',
    approvals: ['DTCP approved', 'RERA TN/01/Layout/0456/2025'],
    locality: 'Guduvanchery',
    city: 'Chennai',
    pincode: '603202',
    nearby: ['Urapakkam', 'GST Road'],
    at: [12.8459, 80.0611],
  },
  {
    code: 'PL-102',
    deal: 'sale',
    kind: 'plot',
    title: 'Plot near Electronic City',
    description: 'Corner plot in a BMRDA-approved layout, close to Electronic City Phase 1.',
    price: lakh(58),
    plot: toSqft(1200, 'sqft'),
    facing: 'East',
    approvals: ['BMRDA approved'],
    locality: 'Electronic City',
    city: 'Bengaluru',
    pincode: '560100',
    nearby: ['Hosur Road', 'Bommasandra'],
    at: [12.8452, 77.6602],
  },
  {
    code: 'PL-103',
    deal: 'sale',
    kind: 'plot',
    title: 'Farm land near Chengalpattu',
    description: 'Two acres of fertile farm land with a borewell and road access.',
    price: lakh(90),
    plot: toSqft(2, 'acre'),
    locality: 'Chengalpattu',
    city: 'Chennai',
    pincode: '603001',
    at: [12.6921, 79.9767],
  },
  {
    code: 'CM-101',
    deal: 'rent',
    kind: 'commercial',
    subtype: 'office',
    title: 'Office space in Guindy',
    description: 'Furnished 40-seat office near Guindy station, with a meeting room and pantry.',
    rent: rupees(1_20_000),
    deposit: rupees(6_00_000),
    maintenance: rupees(10_000),
    builtUp: 2400,
    floor: 4,
    totalFloors: 8,
    furnishing: 'full',
    parking: '4 cars',
    amenities: ['Lift', 'Power backup', 'Air conditioning'],
    locality: 'Guindy',
    city: 'Chennai',
    pincode: '600032',
    nearby: ['Ekkaduthangal', 'Saidapet'],
    at: [13.0067, 80.2206],
  },
  {
    code: 'CM-102',
    deal: 'sale',
    kind: 'commercial',
    subtype: 'shop',
    title: 'Shop space on Indiranagar 100 Feet Road',
    description: 'Ground-floor retail shop with high footfall and a glass frontage.',
    price: lakh(1.9 * 100),
    builtUp: 650,
    floor: 0,
    totalFloors: 3,
    facing: 'North',
    approvals: ['BBMP approved'],
    possession: 'ready',
    locality: 'Indiranagar',
    city: 'Bengaluru',
    pincode: '560038',
    nearby: ['HAL 2nd Stage', 'Domlur'],
    at: [12.9784, 77.6408],
  },
  {
    code: 'CM-103',
    deal: 'rent',
    kind: 'commercial',
    subtype: 'warehouse',
    title: 'Warehouse for rent near Sriperumbudur',
    description: 'Warehouse with a 30 ft ceiling, truck access and a 24-hour guard.',
    rent: rupees(2_50_000),
    deposit: rupees(10_00_000),
    builtUp: 15_000,
    plot: toSqft(1, 'acre'),
    parking: 'Truck yard',
    locality: 'Sriperumbudur',
    city: 'Chennai',
    pincode: '602105',
    at: [12.9675, 79.9419],
  },
];

const LANDMARKS = [
  { name: 'Tidel Park', aliases: ['Tidel', 'Taramani IT park'], pin: pin(12.9893, 80.2486) },
  {
    name: 'Chennai Central',
    aliases: ['Central station', 'MGR Central'],
    pin: pin(13.0827, 80.2757),
  },
  {
    name: 'ITPL',
    aliases: ['Tech Park', 'Whitefield Tech Park', 'International Tech Park'],
    pin: pin(12.9866, 77.7366),
  },
  { name: 'Manyata Tech Park', aliases: ['Manyata'], pin: pin(13.0475, 77.6207) },
];

async function main() {
  const url = process.env.MONGODB_URL ?? '';
  const db = new URL(url.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.slice(1);
  if (!db.endsWith('_dev')) throw new Error(`Refusing to seed "${db}": only *_dev databases.`);

  // Still found after its address is changed in the Admin console.
  const business = await new HotelRepository().findBySlug(SLUG);
  if (!business)
    throw new Error(`Create "${SLUG}" (industry Real estate) in the Admin console first.`);
  if (business.industry !== 'realty') throw new Error(`${SLUG} is not a real-estate business.`);

  let created = 0;
  for (const seed of LISTINGS) {
    const { code, at, locality, city, pincode, nearby, builtUp, carpet, plot, ...fields } = seed;
    const data = {
      ...fields,
      code,
      codeKey: codeKeyOf(code),
      status: 'available',
      amenities: seed.amenities ?? [],
      approvals: seed.approvals ?? [],
      nearby: nearby ?? [],
      areas: { builtUp: builtUp ?? null, carpet: carpet ?? null, plot: plot ?? null },
      address: { line1: null, locality, city, pincode },
      pin: pin(at[0], at[1]),
      photoFileIds: [],
      owner: { name: 'Sample owner', phone: '+91 90000 00000', notes: 'Seed data' },
      source: 'manual',
    };
    const existing = await mongoClient.listing.findFirst({
      where: { hotelId: business.id, codeKey: data.codeKey },
    });
    if (existing) {
      await mongoClient.listing.update({ where: { id: existing.id }, data });
    } else {
      await mongoClient.listing.create({
        data: { id: randomUUID().replace(/-/g, ''), hotelId: business.id, ...data },
      });
      created += 1;
    }
  }
  await mongoClient.hotel.update({
    where: { id: business.id },
    data: { realtySettings: { set: { landmarks: LANDMARKS } } },
  });
  console.log(
    `${SLUG}: ${created} listings added, ${LISTINGS.length - created} updated, ${LANDMARKS.length} landmarks.`,
  );
}

main().then(
  () => process.exit(0),
  (error: Error) => {
    console.error(error.message);
    process.exit(1);
  },
);
