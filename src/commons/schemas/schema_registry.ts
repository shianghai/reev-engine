import type { Schema } from 'mongoose';
import {
    MovieSchema,
    TVShowSchema,
    MusicSchema,
    PodcastSchema,
    VideoGameSchema,
    BookSchema,
    AnimeSchema,
    PersonSchema,
    PlaceSchema,
    CountrySchema,
    OrganizationSchema,
    ProductSchema,
    RecipeSchema,
    RestaurantSchema,
    NewsArticleSchema,
    CourseSchema,
    AcademicPaperSchema,
    MedicalConditionSchema,
    DrugSchema,
    SportEventSchema,
    AthleteSchema,
    EventSchema,
    AnimalSchema,
    PlantSchema,
    ChemicalElementSchema,
    SoftwareSchema,
    HardwareSchema,
    VehicleSchema,
    RealEstateSchema,
    JobListingSchema,
    StockSchema,
    CryptocurrencySchema,
    HotelSchema,
    FlightSchema,
    TouristAttractionSchema,
    FashionItemSchema,
    ArtworkSchema,
    LegalDocumentSchema,
    GovernmentEntitySchema,
    WeatherSchema,
    SocialMediaProfileSchema,
    SocialMediaPostSchema,
    GoogleSchema,
} from './categories/index.js';
import type { CategoryKey } from '../types/ai.js';
import logger from '../utils/logger.js';

// ─── Domains ─────────────────────────────────────────────────────────────────

/**
 * Domain groupings for categories — the same groupings the `categories/` barrel
 * organises the schema files by. `plugin` is the fallback for categories a
 * plugin registers at runtime without declaring one; `special` is for
 * pseudo-categories that back no schema (see `inferenced`).
 */
export const CATEGORY_DOMAINS = {
    entertainment: 'Entertainment',
    people: 'People',
    places: 'Places',
    organizations: 'Organizations',
    commerce: 'Commerce',
    food: 'Food',
    media: 'Media',
    education: 'Education',
    health: 'Health',
    events: 'Events',
    science: 'Science',
    tech: 'Technology',
    services: 'Services',
    legal: 'Legal',
    web: 'Web',
    plugin: 'Plugin-defined',
    special: 'Special',
} as const;

export type CategoryDomain = keyof typeof CATEGORY_DOMAINS;

// ─── Registry Entry ──────────────────────────────────────────────────────────

interface SchemaRegistryEntry {
    schema: Schema;
    description: string;
    /** Human-facing name for the category. */
    label: string;
    /** Domain this category groups under. */
    domain: CategoryDomain;
    /**
     * Subcategories recognised beneath this category — the vocabulary written
     * to an endpoint's `subcategory` and onto the persisted entity. An open
     * list: the manifest validator accepts any non-empty string, and the
     * service treats categories and subcategories as independent vocabularies.
     */
    subcategories: string[];
    /** Whether this entry was loaded from a plugin (vs built-in) */
    dynamic?: boolean;
}

// ─── Schema Registry ─────────────────────────────────────────────────────────

const schemaRegistry: Record<CategoryKey, SchemaRegistryEntry> = {
    movie: {
        schema: MovieSchema, label: 'Movie', domain: 'entertainment',
        description: 'Films, movies, cinema',
        subcategories: ['Feature Film', 'Documentary', 'Short Film', 'Animated Film', 'TV Movie', 'Franchise Entry'],
    },
    tv_show: {
        schema: TVShowSchema, label: 'TV Show', domain: 'entertainment',
        description: 'TV series, television shows, seasons, episodes',
        subcategories: ['Drama Series', 'Comedy Series', 'Reality Show', 'Documentary Series', 'Miniseries', 'Talk Show', 'Season', 'Episode'],
    },
    music: {
        schema: MusicSchema, label: 'Music', domain: 'entertainment',
        description: 'Songs, music tracks, albums, artists',
        subcategories: ['Song', 'Album', 'EP', 'Single', 'Musician', 'Band', 'Playlist'],
    },
    podcast: {
        schema: PodcastSchema, label: 'Podcast', domain: 'entertainment',
        description: 'Podcasts, audio shows, episodes',
        subcategories: ['Podcast Series', 'Podcast Episode', 'Audio Drama'],
    },
    video_game: {
        schema: VideoGameSchema, label: 'Video Game', domain: 'entertainment',
        description: 'Video games, PC/console/mobile games',
        subcategories: ['Console Game', 'PC Game', 'Mobile Game', 'Browser Game', 'DLC', 'Game Franchise'],
    },
    book: {
        schema: BookSchema, label: 'Book', domain: 'entertainment',
        description: 'Books, novels, publications, literature',
        subcategories: ['Novel', 'Non-fiction', 'Textbook', 'Comic', 'Graphic Novel', 'Audiobook', 'Poetry'],
    },
    anime: {
        schema: AnimeSchema, label: 'Anime', domain: 'entertainment',
        description: 'Anime, Japanese animation and manga',
        subcategories: ['Anime Series', 'Anime Film', 'OVA', 'Manga', 'Light Novel'],
    },
    person: {
        schema: PersonSchema, label: 'Person', domain: 'people',
        description: 'People, celebrities, public figures, biographies',
        subcategories: ['Actor', 'Musician', 'Author', 'Politician', 'Scientist', 'Entrepreneur', 'Influencer', 'Historical Figure', 'Director'],
    },
    athlete: {
        schema: AthleteSchema, label: 'Athlete', domain: 'people',
        description: 'Athletes, sports players, sportspeople',
        subcategories: ['Football Player', 'Basketball Player', 'Cricketer', 'Tennis Player', 'Boxer', 'Athletics', 'Motorsport Driver', 'Coach'],
    },
    place: {
        schema: PlaceSchema, label: 'Place', domain: 'places',
        description: 'Places, locations, businesses, landmarks',
        subcategories: ['City', 'Neighbourhood', 'Landmark', 'Park', 'Beach', 'Business Location', 'Address'],
    },
    country: {
        schema: CountrySchema, label: 'Country', domain: 'places',
        description: 'Countries, nations, territories',
        subcategories: ['Sovereign State', 'Territory', 'Region', 'State/Province'],
    },
    tourist_attraction: {
        schema: TouristAttractionSchema, label: 'Tourist Attraction', domain: 'places',
        description: 'Tourist attractions, sightseeing, landmarks',
        subcategories: ['Museum', 'Monument', 'Theme Park', 'National Park', 'Historic Site', 'Zoo', 'Aquarium'],
    },
    organization: {
        schema: OrganizationSchema, label: 'Organization', domain: 'organizations',
        description: 'Companies, organizations, corporations, NGOs',
        subcategories: ['Company', 'Startup', 'Non-profit', 'University', 'Sports Club', 'Media Outlet', 'Religious Organization'],
    },
    government_entity: {
        schema: GovernmentEntitySchema, label: 'Government Entity', domain: 'organizations',
        description: 'Government entities, agencies, departments',
        subcategories: ['Ministry', 'Agency', 'Department', 'Local Authority', 'Regulator', 'Court'],
    },
    product: {
        schema: ProductSchema, label: 'Product', domain: 'commerce',
        description: 'Consumer products, goods, merchandise',
        subcategories: ['Electronics', 'Appliance', 'Furniture', 'Toy', 'Beauty', 'Sports Equipment', 'Book', 'Grocery'],
    },
    fashion_item: {
        schema: FashionItemSchema, label: 'Fashion Item', domain: 'commerce',
        description: 'Fashion, clothing, apparel, accessories',
        subcategories: ['Clothing', 'Footwear', 'Accessory', 'Jewellery', 'Bag', 'Watch', 'Eyewear'],
    },
    stock: {
        schema: StockSchema, label: 'Stock', domain: 'commerce',
        description: 'Stocks, equities, market securities',
        subcategories: ['Common Stock', 'ETF', 'Index', 'Mutual Fund', 'Bond', 'Commodity'],
    },
    cryptocurrency: {
        schema: CryptocurrencySchema, label: 'Cryptocurrency', domain: 'commerce',
        description: 'Cryptocurrencies, digital currencies, tokens',
        subcategories: ['Coin', 'Token', 'Stablecoin', 'NFT', 'DeFi Protocol'],
    },
    recipe: {
        schema: RecipeSchema, label: 'Recipe', domain: 'food',
        description: 'Recipes, cooking instructions, food preparation',
        subcategories: ['Main Course', 'Appetizer', 'Dessert', 'Beverage', 'Baking', 'Salad', 'Soup', 'Breakfast'],
    },
    restaurant: {
        schema: RestaurantSchema, label: 'Restaurant', domain: 'food',
        description: 'Restaurants, eateries, food establishments',
        subcategories: ['Fine Dining', 'Fast Food', 'Cafe', 'Bar', 'Bakery', 'Food Truck', 'Takeaway'],
    },
    news_article: {
        schema: NewsArticleSchema, label: 'News Article', domain: 'media',
        description: 'News articles, journalism, press coverage',
        subcategories: ['Breaking News', 'Opinion', 'Investigative', 'Sports', 'Business', 'Technology', 'Politics', 'Entertainment'],
    },
    social_media_profile: {
        schema: SocialMediaProfileSchema, label: 'Social Media Profile', domain: 'media',
        description: 'Social media profiles, user accounts',
        subcategories: ['Personal Account', 'Brand Account', 'Creator Account', 'Community', 'Verified Account'],
    },
    social_media_post: {
        schema: SocialMediaPostSchema, label: 'Social Media Post', domain: 'media',
        description: 'Social media posts, tweets, updates',
        subcategories: ['Text Post', 'Image Post', 'Video Post', 'Thread', 'Repost', 'Live Stream'],
    },
    artwork: {
        schema: ArtworkSchema, label: 'Artwork', domain: 'media',
        description: 'Art, paintings, sculptures, creative works',
        subcategories: ['Painting', 'Sculpture', 'Photograph', 'Digital Art', 'Print', 'Installation'],
    },
    course: {
        schema: CourseSchema, label: 'Course', domain: 'education',
        description: 'Online courses, educational programs, tutorials',
        subcategories: ['Online Course', 'Degree Programme', 'Certification', 'Bootcamp', 'Workshop', 'Tutorial'],
    },
    academic_paper: {
        schema: AcademicPaperSchema, label: 'Academic Paper', domain: 'education',
        description: 'Academic papers, research, scientific publications',
        subcategories: ['Journal Article', 'Conference Paper', 'Preprint', 'Thesis', 'Review Article', 'Dataset'],
    },
    medical_condition: {
        schema: MedicalConditionSchema, label: 'Medical Condition', domain: 'health',
        description: 'Medical conditions, diseases, health issues',
        subcategories: ['Infectious Disease', 'Chronic Condition', 'Mental Health', 'Injury', 'Genetic Disorder', 'Symptom'],
    },
    drug: {
        schema: DrugSchema, label: 'Drug', domain: 'health',
        description: 'Medications, pharmaceuticals, drugs',
        subcategories: ['Prescription Drug', 'Over-the-counter', 'Vaccine', 'Supplement', 'Generic', 'Controlled Substance'],
    },
    event: {
        schema: EventSchema, label: 'Event', domain: 'events',
        description: 'Events, concerts, festivals, conferences',
        subcategories: ['Concert', 'Festival', 'Conference', 'Exhibition', 'Theatre', 'Webinar', 'Ceremony'],
    },
    sport_event: {
        schema: SportEventSchema, label: 'Sport Event', domain: 'events',
        description: 'Sports events, matches, games, competitions',
        subcategories: ['Match', 'Tournament', 'League Fixture', 'Championship', 'Race', 'Friendly'],
    },
    animal: {
        schema: AnimalSchema, label: 'Animal', domain: 'science',
        description: 'Animals, wildlife, species',
        subcategories: ['Mammal', 'Bird', 'Reptile', 'Amphibian', 'Fish', 'Insect', 'Marine Life', 'Pet Breed'],
    },
    plant: {
        schema: PlantSchema, label: 'Plant', domain: 'science',
        description: 'Plants, flowers, trees, vegetation',
        subcategories: ['Tree', 'Flower', 'Shrub', 'Herb', 'Grass', 'Fungus', 'Crop'],
    },
    chemical_element: {
        schema: ChemicalElementSchema, label: 'Chemical Element', domain: 'science',
        description: 'Chemical elements, periodic table entries',
        subcategories: ['Metal', 'Non-metal', 'Metalloid', 'Noble Gas', 'Halogen', 'Lanthanide', 'Actinide'],
    },
    weather: {
        schema: WeatherSchema, label: 'Weather', domain: 'science',
        description: 'Weather data, forecasts, climate information',
        subcategories: ['Current Conditions', 'Forecast', 'Historical Record', 'Severe Weather Alert', 'Climate Summary'],
    },
    software: {
        schema: SoftwareSchema, label: 'Software', domain: 'tech',
        description: 'Software applications, programs, apps',
        subcategories: ['Web App', 'Mobile App', 'Desktop App', 'Library', 'Operating System', 'Game Engine', 'SaaS Platform'],
    },
    hardware: {
        schema: HardwareSchema, label: 'Hardware', domain: 'tech',
        description: 'Hardware devices, electronics, gadgets',
        subcategories: ['Smartphone', 'Laptop', 'Desktop', 'Tablet', 'Wearable', 'Peripheral', 'Component', 'Networking Device'],
    },
    vehicle: {
        schema: VehicleSchema, label: 'Vehicle', domain: 'services',
        description: 'Vehicles, cars, motorcycles, trucks',
        subcategories: ['Car', 'Motorcycle', 'Truck', 'Bus', 'Bicycle', 'Boat', 'Aircraft', 'EV'],
    },
    real_estate: {
        schema: RealEstateSchema, label: 'Real Estate', domain: 'services',
        description: 'Real estate, properties, homes, apartments',
        subcategories: ['Apartment', 'House', 'Land', 'Commercial Property', 'Office Space', 'Rental', 'For Sale'],
    },
    job_listing: {
        schema: JobListingSchema, label: 'Job Listing', domain: 'services',
        description: 'Job listings, employment, career opportunities',
        subcategories: ['Full-time', 'Part-time', 'Contract', 'Internship', 'Remote', 'Freelance'],
    },
    hotel: {
        schema: HotelSchema, label: 'Hotel', domain: 'services',
        description: 'Hotels, lodging, accommodations',
        subcategories: ['Hotel', 'Resort', 'Hostel', 'Guest House', 'Apartment Rental', 'Lodge', 'Bed & Breakfast'],
    },
    flight: {
        schema: FlightSchema, label: 'Flight', domain: 'services',
        description: 'Flights, air travel, airline routes',
        subcategories: ['Direct Flight', 'Connecting Flight', 'Charter', 'Domestic', 'International'],
    },
    legal_document: {
        schema: LegalDocumentSchema, label: 'Legal Document', domain: 'legal',
        description: 'Legal documents, court cases, laws, regulations',
        subcategories: ['Court Case', 'Statute', 'Regulation', 'Contract', 'Patent', 'Treaty'],
    },
    google: {
        schema: GoogleSchema, label: 'Web Page', domain: 'web',
        description: 'General web page, search result (fallback)',
        subcategories: ['Article', 'Blog Post', 'Landing Page', 'Forum Thread', 'Documentation', 'Directory Listing'],
    },
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Extract field names and types from a Mongoose schema for AI prompting.
 */
export function getSchemaFields(schema: Schema): Record<string, string | Record<string, string>> {
    const fields: Record<string, string | Record<string, string>> = {};

    for (const [key, pathObj] of Object.entries(schema.paths)) {
        if (key === '_id' || key === '__v') continue;

        if (key.includes('.')) {
            const parts = key.split('.');
            let current: Record<string, unknown> = fields;
            for (let i = 0; i < parts.length - 1; i++) {
                const part = parts[i]!;
                if (typeof current[part] !== 'object' || current[part] === null) {
                    current[part] = {};
                }
                current = current[part] as Record<string, unknown>;
            }
            current[parts[parts.length - 1]!] = (pathObj as { instance?: string }).instance || 'Mixed';
        } else {
            fields[key] = (pathObj as { instance?: string }).instance || 'Mixed';
        }
    }

    return fields;
}

/**
 * Get a compact category → description map for the classification prompt.
 */
export function getCategoryList(): Record<CategoryKey, string> {
    const list: Record<string, string> = {};
    for (const [key, entry] of Object.entries(schemaRegistry)) {
        list[key] = entry.description;
    }
    return list as Record<CategoryKey, string>;
}

/**
 * Get the field definitions for a specific category.
 */
export function getCategoryFields(categoryKey: CategoryKey): Record<string, string | Record<string, string>> | null {
    const entry = schemaRegistry[categoryKey];
    if (!entry) return null;
    return getSchemaFields(entry.schema);
}

/**
 * Get all valid category keys.
 */
export function getCategoryKeys(): CategoryKey[] {
    return Object.keys(schemaRegistry) as CategoryKey[];
}

// ─── Category Listing ────────────────────────────────────────────────────────

/** A category as presented to API consumers and the portal. */
export interface CategoryInfo {
    /** Registry key — the value written to an endpoint's `category`. */
    key: string;
    label: string;
    domain: CategoryDomain;
    domainLabel: string;
    description: string;
    /** True for categories registered at runtime by a plugin. */
    dynamic: boolean;
    subcategories: string[];
}

/**
 * List every category the service covers, sorted by domain then label. Read
 * straight off the live registry, so plugin-registered schemas appear
 * alongside the built-ins.
 */
export function listCategories(): CategoryInfo[] {
    const domainOrder = Object.keys(CATEGORY_DOMAINS) as CategoryDomain[];

    return Object.entries(schemaRegistry)
        .map(([key, entry]) => ({
            key,
            label: entry.label,
            domain: entry.domain,
            domainLabel: CATEGORY_DOMAINS[entry.domain],
            description: entry.description,
            dynamic: entry.dynamic === true,
            subcategories: entry.subcategories,
        }))
        .sort((a, b) => {
            const byDomain = domainOrder.indexOf(a.domain) - domainOrder.indexOf(b.domain);
            return byDomain !== 0 ? byDomain : a.label.localeCompare(b.label);
        });
}

/** Subcategories registered under one category; empty for unknown keys. */
export function getSubcategories(categoryKey: CategoryKey): string[] {
    return schemaRegistry[categoryKey]?.subcategories ?? [];
}

/**
 * Every subcategory the service recognises, deduplicated and sorted — a flat
 * vocabulary independent of any one category. Some values are deliberately
 * shared across categories (e.g. "Book" under both `book` and `product`), which
 * is why this is a set union rather than a concatenation.
 */
export function listAllSubcategories(): string[] {
    const all = new Set<string>();
    for (const entry of Object.values(schemaRegistry)) {
        for (const sub of entry.subcategories) all.add(sub);
    }
    return [...all].sort((a, b) => a.localeCompare(b));
}

/** Domains in presentation order, as `{ key, label }`. */
export function listDomains(): Array<{ key: CategoryDomain; label: string }> {
    return (Object.entries(CATEGORY_DOMAINS) as Array<[CategoryDomain, string]>).map(([key, label]) => ({ key, label }));
}

// ─── Dynamic Registration ────────────────────────────────────────────────────

/** Optional presentation metadata a plugin may declare for its schema. */
export interface RegisterSchemaOptions {
    /** Defaults to the key title-cased (`movie_theater` → `Movie Theater`). */
    label?: string;
    /** Defaults to `plugin`. */
    domain?: CategoryDomain;
    /** Defaults to none — the category then contributes no subcategories. */
    subcategories?: string[];
}

/** `movie_theater` → `Movie Theater`, for schemas registered without a label. */
function deriveLabel(key: string): string {
    return key
        .split('_')
        .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
        .join(' ');
}

/**
 * Register a schema at runtime (used by the plugin system).
 * Will not overwrite built-in schemas.
 */
export function registerSchema(
    key: string,
    schema: Schema,
    description: string,
    options: RegisterSchemaOptions = {},
): boolean {
    if (schemaRegistry[key] && !schemaRegistry[key].dynamic) {
        logger.warn({ key }, 'Cannot overwrite built-in schema');
        return false;
    }
    schemaRegistry[key] = {
        schema,
        description,
        label: options.label ?? deriveLabel(key),
        domain: options.domain ?? 'plugin',
        subcategories: options.subcategories ?? [],
        dynamic: true,
    };
    logger.debug({ key }, 'Schema registered dynamically');
    return true;
}

/**
 * Unregister a dynamically-loaded schema.
 * Built-in schemas cannot be unregistered.
 */
export function unregisterSchema(key: string): boolean {
    const entry = schemaRegistry[key];
    if (!entry) return false;
    if (!entry.dynamic) {
        logger.warn({ key }, 'Cannot unregister built-in schema');
        return false;
    }
    delete schemaRegistry[key];
    logger.debug({ key }, 'Schema unregistered');
    return true;
}

/**
 * Remove all dynamically-loaded schemas (preserves built-ins).
 */
export function clearDynamicSchemas(): void {
    for (const key of Object.keys(schemaRegistry)) {
        if (schemaRegistry[key]?.dynamic) {
            delete schemaRegistry[key];
        }
    }
    logger.debug('All dynamic schemas cleared');
}

/**
 * Check if a schema key is registered.
 */
export function isRegistered(key: string): boolean {
    return key in schemaRegistry;
}

/**
 * Runtime validation: check if a string is a valid registered category key.
 */
export function isValidCategoryKey(key: string): boolean {
    return key in schemaRegistry;
}

export default schemaRegistry;
