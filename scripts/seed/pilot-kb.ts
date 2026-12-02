import 'reflect-metadata';
import * as dotenv from 'dotenv';

dotenv.config();

import { ConfigService } from '../../src/config/config.service';
import { IngestionService, type KbSourceType } from '../../src/knowledge/ingestion.service';
import { KnowledgeRepository } from '../../src/knowledge/knowledge.repository';
import { EmbeddingsService } from '../../src/llm/embeddings.service';
import { HotelRepository } from '../../src/prisma/mongo/repositories/hotel.repository';

/**
 * Seeds a synthetic but realistic knowledge base for the pilot hotel.
 *
 * All facts are invented for "Pilot Hotel", a fictional property in Pune. They
 * exist so retrieval and reply quality can be evaluated without a real hotel's
 * data, and so the demo has something coherent to answer from.
 *
 * Re-runnable: unchanged documents are skipped by the ingestion layer.
 */

interface SeedSource {
  key: string;
  type: KbSourceType;
  title: string;
  body: string;
}

const SOURCES: SeedSource[] = [
  {
    key: 'profile',
    type: 'profile',
    title: 'Pilot Hotel — Overview',
    body: `# About Pilot Hotel

Pilot Hotel is a 42-room boutique hotel in Koregaon Park, Pune, built around a
courtyard garden and a rooftop pool. It opened in 2019 and is managed by the
same family that runs the adjoining Neem restaurant.

## Who it suits
The hotel is designed for leisure travellers, couples and small business
groups. It is quiet, with no nightclub or banquet hall, and does not host large
weddings.

## At a glance
- 42 rooms across four categories
- Rooftop pool and gym
- One all-day restaurant, Neem
- Free parking for 30 cars
- 4 km from Pune Junction railway station
- 8 km from Pune airport (PNQ)

## Address
Pilot Hotel, Lane 7, Koregaon Park, Pune 411001, Maharashtra, India.
The entrance is on the lane side; look for the yellow gate next to the
bookshop.`,
  },
  {
    key: 'rooms',
    type: 'rooms',
    title: 'Room Types and Inclusions',
    body: `# Rooms

All room rates include breakfast for two at Neem, Wi-Fi and access to the pool
and gym. Rates are per room per night and exclude 12% GST.

## Garden Room
28 sq m, queen bed, courtyard view, walk-in shower. Sleeps two adults. Best
value for solo travellers and couples. Extra bed not possible.

## Terrace Room
34 sq m, king bed, private balcony facing the garden, rain shower. Sleeps two
adults and one child under 12 on a sofa bed.

## Pool Suite
48 sq m, king bed, separate living area, direct pool access from the terrace.
Sleeps two adults and two children, or three adults with an extra bed.

## Family Suite
56 sq m, one king bedroom and one twin bedroom, two bathrooms. Sleeps four
adults comfortably; a fifth guest can use a rollaway bed.

## Extra beds and children
An extra bed costs INR 900 per night including breakfast. Children under 6 stay
free in an existing bed. Cots are free on request, subject to availability.

## Accessibility
Two Garden Rooms on the ground floor are step-free and have grab rails in the
bathroom. The lift reaches all floors.`,
  },
  {
    key: 'dining',
    type: 'dining',
    title: 'Neem Restaurant and Bar',
    body: `# Dining at Neem

Neem is the hotel's all-day restaurant on the ground floor, opening onto the
courtyard. It serves Maharashtrian, North Indian and continental food.

## Hours
- Breakfast: 7:00 am to 10:30 am (buffet)
- Lunch: 12:30 pm to 3:00 pm
- Dinner: 7:00 pm to 11:00 pm
- Bar: 12:00 pm to 11:30 pm

## Breakfast
The buffet is included in every room rate. It includes a live poha and dosa
counter, eggs to order, fruit, yoghurt and filter coffee. Guests with allergies
should tell the server; the kitchen keeps a nut-free preparation area.

## Room service
Available 24 hours for a limited menu. A tray charge of INR 150 applies between
11:00 pm and 6:00 am.

## Dietary needs
Vegetarian, Jain and gluten-free dishes are marked on the menu. The kitchen can
prepare vegan versions of most curries with a day's notice.

## Outside guests
Non-resident guests are welcome at Neem and the bar. Reservations are
recommended on Friday and Saturday evenings.`,
  },
  {
    key: 'policies-cancellation',
    type: 'policies',
    title: 'Cancellation and Payment Policy',
    body: `# Cancellation and payment

## Standard rates
- Free cancellation until 72 hours before check-in.
- Cancelling within 72 hours is charged one night's room rate plus tax.
- No-shows are charged one night's room rate plus tax.

## Non-refundable rates
Some promotional rates are non-refundable and non-changeable. The rate
description at the time of booking always states this clearly.

## Payment
A valid card is required to hold the room. Standard rates are charged at the
hotel at check-out; non-refundable rates are charged in full at booking.

## Refunds
Refunds to a card take 5 to 7 working days to appear, depending on the bank.
Refunds are always made to the original payment method.

## Changes
Date changes are free until 72 hours before arrival, subject to availability
and any rate difference.`,
  },
  {
    key: 'policies-checkin',
    type: 'policies',
    title: 'Check-in, Check-out and ID',
    body: `# Check-in and check-out

## Timings
- Check-in from 2:00 pm
- Check-out by 11:00 am

Early check-in from 10:00 am and late check-out until 2:00 pm can be requested
for INR 750 each, subject to availability. The front desk confirms on the day.

## Documents
Every adult guest must show a government photo ID at check-in. Indian guests
can use Aadhaar, passport, driving licence or voter ID. Foreign guests must
present a passport and a valid Indian visa; the hotel files the required Form C
with the authorities.

## Luggage
Luggage can be stored free of charge before check-in and after check-out.

## Visitors
Visitors are allowed in the lobby, restaurant and bar. For security, visitors
may not go up to guest floors. Overnight guests must be registered at the front
desk.`,
  },
  {
    key: 'policies-pets',
    type: 'policies',
    title: 'Pets and Smoking Policy',
    body: `# Pets and smoking

## Pets
Pilot Hotel does not accept pets, with the exception of registered assistance
dogs, which stay free in any room.

## Smoking
The hotel is completely non-smoking indoors, including all rooms and the
restaurant. Smoking is allowed only in the marked area beside the pool deck.

## Damages
Guests are responsible for damage beyond normal wear. The hotel will share a
photo and a written estimate before charging anything.

## Quiet hours
Quiet hours are 10:00 pm to 7:00 am in corridors and the courtyard.`,
  },
  {
    key: 'amenities',
    type: 'amenities',
    title: 'Pool, Gym and Other Amenities',
    body: `# Amenities

## Rooftop pool
Open 6:00 am to 9:00 pm. Depth 1.2 m throughout, so it is not suitable for
diving. Children must be supervised by an adult. Towels are provided at the
pool deck; outside towels are not allowed.

## Gym
Open 24 hours with a room key. Cardio machines, free weights and a stretching
area. Personal trainers can be arranged with a day's notice for INR 1,500 per
session.

## Wi-Fi
Free high-speed Wi-Fi in all rooms and public areas. The network is
"Pilot-Guest" and the password is printed on the room key card.

## Laundry
Same-day laundry for items handed in before 10:00 am. Express four-hour service
costs 50% more.

## Parking
Free covered parking for 30 cars. Parking cannot be reserved in advance. EV
charging is available at two bays in the basement.

## Spa
There is no spa on site. The front desk can book nearby Ayurvedic treatments
and arrange transport.`,
  },
  {
    key: 'location-transfers',
    type: 'location',
    title: 'Location, Airport Transfers and Directions',
    body: `# Getting here

## From Pune airport (PNQ)
The airport is 8 km away, about 25 minutes outside peak traffic. The hotel's
airport pickup costs INR 1,200 per car (up to three passengers) and INR 1,800
for an SUV. Book at least 4 hours before arrival and share the flight number.

## Taxis and app cabs
Ola and Uber are available at the airport and around Koregaon Park. A typical
airport fare is INR 350 to 500.

## Railway
Pune Junction is 4 km away, about 15 minutes. A prepaid auto from the station
costs roughly INR 150.

## Nearby
- Koregaon Park high street: 5 minutes on foot
- Osho Garden: 10 minutes on foot
- Phoenix Marketcity mall: 6 km
- Pune airport: 8 km
- Lonavala: 65 km, about 90 minutes by road

## Parking and drop-off
The gate is on Lane 7. Cars can stop briefly at the gate; the basement car park
entrance is 30 m further along the lane.`,
  },
  {
    key: 'faq',
    type: 'faq',
    title: 'Frequently Asked Questions',
    body: `# Common guest questions

## Is breakfast included?
Yes. Every room rate includes the buffet breakfast for two at Neem, 7:00 am to
10:30 am.

## Do you have a pool?
Yes, a rooftop pool open 6:00 am to 9:00 pm, 1.2 m deep, with towels provided.

## Can I check in early?
Early check-in from 10:00 am costs INR 750 and depends on availability. Ask the
front desk on the day; we cannot guarantee it in advance.

## Is parking free?
Yes, covered parking is free for guests. Spaces cannot be reserved.

## Do you allow pets?
No pets, except registered assistance dogs.

## Is airport pickup available?
Yes, INR 1,200 per car or INR 1,800 for an SUV, booked at least 4 hours ahead
with your flight number.

## Do you have connecting rooms?
The Family Suite has two bedrooms and two bathrooms. Separate connecting rooms
are not available.

## Can I pay by UPI?
Yes, UPI, cards and cash are accepted at the front desk. International cards
are accepted; the hotel cannot accept traveller's cheques.

## Is there a lift?
Yes, the lift reaches all floors, and two ground-floor rooms are step-free.`,
  },
  {
    key: 'staff-answer-early-checkin',
    type: 'staff_answer',
    title: 'Front desk note: early check-in during peak season',
    body: `# Early check-in in December

Between 20 December and 5 January the hotel runs at full occupancy, so early
check-in before 2:00 pm is usually not possible even for a fee. Guests arriving
on a morning flight should be told they can leave luggage at the front desk and
use the pool and restaurant until the room is ready.

Outside this period, early check-in from 10:00 am is INR 750 subject to
availability.`,
  },
];

async function main(): Promise<void> {
  const hotelSlug = process.env.SEED_HOTEL_SLUG?.trim() || 'pilot-hotel';

  const hotels = new HotelRepository();
  const hotel = await hotels.findBySlug(hotelSlug);
  if (!hotel) throw new Error(`Hotel "${hotelSlug}" not found. Run pnpm seed:pilot first.`);

  const config = new ConfigService();
  const embeddings = new EmbeddingsService(config);
  const repo = new KnowledgeRepository();
  const ingestion = new IngestionService(repo, embeddings);

  console.log(
    `Seeding ${SOURCES.length} KB sources for ${hotel.slug} (${embeddings.provider} embeddings)\n`,
  );

  let created = 0;
  let reused = 0;
  let chunks = 0;

  for (const source of SOURCES) {
    const result = await ingestion.ingest({
      hotelId: hotel.id,
      type: source.type,
      externalKey: source.key,
      title: source.title,
      body: source.body,
    });

    if (result.reused) {
      reused += 1;
      console.log(`= ${source.key} v${result.version} (unchanged, ${result.chunks} chunks)`);
    } else {
      created += 1;
      chunks += result.chunks;
      console.log(`+ ${source.key} v${result.version} (${result.chunks} chunks)`);
    }
  }

  await hotels.bumpKbVersion(hotel.id);

  console.log(
    `\ncreated ${created}, reused ${reused}, new chunks ${chunks}, active chunks ${await repo.countChunks(hotel.id)}`,
  );
}

main().catch((error: unknown) => {
  console.error('KB seed failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
